import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import makeWASocket, { DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, Browsers } from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { createLovableClient } from './lovable-factory.js';
import { createPaymentClients } from './payments-factory.js';
import { loadInstanceConfig, loadConfigFromDb } from './config.js';
import type { InstanceConfig } from './config.js';
import { startReminders } from './reminders.js';
import { SEPARATOR, formatMsg, formatJid, resolveJid, WhatsAppNumberNotFoundError } from './utils.js';
import { generateAnamnesisPDF, uploadAnamnesis } from './pdf-service.js';

// Pega o argumento (caminho JSON ou slug do banco)
const configPath = process.argv[2];
if (!configPath) {
    console.error('❌ Caminho ou slug da configuração não fornecido!');
    process.exit(1);
}

// Carrega a configuração inicial
let config: InstanceConfig;
if (configPath.endsWith('.json')) {
    config = loadInstanceConfig(configPath);
} else if (configPath === 'natan' && fs.existsSync(path.resolve('data/instances/natan.json'))) {
    config = loadInstanceConfig(path.resolve('data/instances/natan.json'));
} else {
    config = await loadConfigFromDb(configPath);
}

// Inicializa cliente mestre para persistência de estado
const masterSupabase = createClient(process.env.MASTER_SUPABASE_URL!, process.env.MASTER_SUPABASE_KEY!);

// Inicializa clients
const supabase = createClient(config.supabaseUrl, config.supabaseKey);
const lovable = createLovableClient(config);
const payments = createPaymentClients(config);

const app = express();
app.use(cors());
app.use(express.json());


let globalSock: any = null;
let latestQR = '';
let reminderInterval: NodeJS.Timeout | null = null;

const delay = (ms: number) => new Promise(res => setTimeout(res, ms));

// Middleware de segurança para webhooks
const authMiddleware = (req: any, res: any, next: any) => {
    const authHeader = req.headers['authorization'];
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : null;
    const bodyToken = (req.body && typeof req.body === 'object') ? req.body.token : null;
    const token = req.headers['x-webhook-token'] || bodyToken || req.query.token || bearerToken;

    if (token !== config.webhookSecret) {
        console.log(`[🔐 ${config.id}] Bloqueado: Token inválido.`);
        return res.status(401).json({ erro: 'Não autorizado' });
    }
    next();
};

app.post('/api/refresh', authMiddleware, (req, res) => {
    try {
        config = loadInstanceConfig(configPath);
        console.log(`[🔄 ${config.id}] Configuração recarregada!`);
        res.json({ sucesso: true });
    } catch (err: any) {
        res.status(500).json({ erro: err.message });
    }
});

app.post('/webhook/notificacao', authMiddleware, async (req: any, res: any) => {
    try {
        const { numero, mensagem } = req.body;
        if (!numero || !mensagem) return res.status(400).json({ erro: 'Faltando dados' });

        // LOG para rastrear a origem de mensagens inesperadas
        console.log(`[📨 ${config.id}] Webhook recebido | IP: ${req.ip} | Numero: ${numero} | Msg: "${mensagem}"`);

        // BLOQUEIO ESTRITO: Não envia nada que contenha "teste" ou "ola teste"
        const msgLower = mensagem.toLowerCase().trim();
        if (msgLower.includes('teste')) {
            console.log(`[🚫 ${config.id}] Mensagem contendo "teste" BLOQUEADA.`);
            return res.json({ sucesso: true, aviso: 'Mensagem de teste ignorada' });
        }

        if (globalSock) {
            // Resolve o JID dinamicamente ou com fallback inteligente para DDI/DDD brasileiro
            const jid = await resolveJid(globalSock, numero, { strict: true });
            console.log(`[📨 ${config.id}] Enviando webhook para JID resolvido: ${jid}`);
            
            if (globalSock.sendWithTyping) {
                await globalSock.sendWithTyping(jid, { text: mensagem });
            } else {
                await globalSock.sendMessage(jid, { text: mensagem });
            }
            res.json({ sucesso: true });
        } else {
            res.status(503).json({ erro: 'Bot desconectado' });
        }
    } catch (err: any) {
        console.error(`[📨 ${config.id}] Erro no webhook/notificacao:`, err.message || err);
        if (err instanceof WhatsAppNumberNotFoundError) {
            return res.status(422).json({ erro: err.message, codigo: 'NUMERO_SEM_WHATSAPP' });
        }
        res.status(500).json({ erro: err.message });
    }
});

app.post('/webhook/mercadopago', async (req: any, res: any) => {
    try {
        const paymentId = req.query?.['data.id'] || req.query?.data?.id || req.body?.data?.id;
        if (!paymentId) return res.status(200).send('No ID');

        console.log(`[💸 ${config.id}] Webhook Mercado Pago recebido. Payment ID: ${paymentId}`);

        if (!config.mercadopagoAccessToken) {
            console.log(`[💸 ${config.id}] Ignorado: Sem token do Mercado Pago configurado.`);
            return res.status(200).send('No Token Configured');
        }

        const { MercadoPagoConfig, Payment } = await import('mercadopago');
        const clientMP = new MercadoPagoConfig({ accessToken: config.mercadopagoAccessToken });
        const payment = new Payment(clientMP);

        const paymentData = await payment.get({ id: paymentId });
        
        if (paymentData.status === 'approved') {
            const extRef = paymentData.external_reference;
            
            if (extRef && extRef.startsWith('AGEN_')) {
                // Buscar o agendamento
                const { data: appt, error } = await masterSupabase
                    .from('appointments')
                    .select('*')
                    .eq('external_reference', extRef)
                    .single();

                if (appt && appt.status === 'pendente') {
                    // Atualizar para confirmado
                    await masterSupabase
                        .from('appointments')
                        .update({ status: 'confirmado' })
                        .eq('id', appt.id);

                    // Enviar msg de sucesso
                    const jid = await resolveJid(globalSock, appt.customer_whatsapp);


                    const dataBR = appt.date.split('-').reverse().join('/');
                    const msgSucesso = `✅ *PAGAMENTO APROVADO E AGENDAMENTO CONFIRMADO!*\n\n${SEPARATOR}\n\n` +
                        `Tudo certo, *${appt.customer_name}*!\nSeu pagamento de R$ ${parseFloat(appt.amount).toFixed(2).replace('.',',')} foi aprovado e seu horário está garantido!\n\n` +
                        `📅 *Data:* ${dataBR}\n🕐 *Horário:* ${appt.time}\n\n` +
                        `${SEPARATOR}\n_Te esperamos no estúdio! ✨_`;

                    if (globalSock && globalSock.sendWithTyping) {
                        await globalSock.sendWithTyping(jid, { text: msgSucesso });
                    } else if (globalSock && globalSock.sendMessage) {
                        await globalSock.sendMessage(jid, { text: msgSucesso });
                    }

                    // Limpar o state para a pessoa
                    await savePersistentState(jid, { state: 'START' });
                } else if (!appt) {
                    // Tenta na base especifica se a master nao tiver (fallback pra estrutura antiga)
                    const { data: localAppt } = await supabase
                        .from('appointments')
                        .select('*')
                        .eq('external_reference', extRef)
                        .single();

                    if (localAppt && localAppt.status === 'pendente') {
                        await supabase.from('appointments').update({ status: 'confirmado' }).eq('id', localAppt.id);
                        const jid = await resolveJid(globalSock, localAppt.customer_whatsapp);


                        const dataBR = localAppt.date.split('-').reverse().join('/');
                        const msgSucesso = `✅ *PAGAMENTO APROVADO E AGENDAMENTO CONFIRMADO!*\n\n${SEPARATOR}\n\n` +
                            `Tudo certo, *${localAppt.customer_name}*!\nSeu pagamento de R$ ${parseFloat(localAppt.amount).toFixed(2).replace('.',',')} foi aprovado e seu horário está garantido!\n\n` +
                            `📅 *Data:* ${dataBR}\n🕐 *Horário:* ${localAppt.time}\n\n` +
                            `${SEPARATOR}\n_Te esperamos no estúdio! ✨_`;

                        if (globalSock?.sendWithTyping) await globalSock.sendWithTyping(jid, { text: msgSucesso });
                        await savePersistentState(jid, { state: 'START' });
                    }
                }
            }
        }

        res.status(200).send('OK');
    } catch (err) {
        console.error("Erro MP Webhook:", err);
        res.status(500).send('Error');
    }
});

const processedMessages = new Set<string>();
const typingContacts = new Set<string>();

// ── TIMEOUT DE INATIVIDADE ──
const inactivityTimers = new Map<string, NodeJS.Timeout>();
const INACTIVITY_MS = 10 * 60 * 1000; // 10 minutos

function cancelInactivityTimer(jid: string) {
    if (inactivityTimers.has(jid)) {
        clearTimeout(inactivityTimers.get(jid)!);
        inactivityTimers.delete(jid);
    }
}

function resetInactivityTimer(jid: string, sock: any) {
    cancelInactivityTimer(jid);
    const timer = setTimeout(async () => {
        inactivityTimers.delete(jid);
        try {
            await savePersistentState(jid, { state: 'START' });
            const msg =
                `⏰ Sua sessão foi encerrada por inatividade.\n\n` +
                `Quando quiser agendar ou tiver dúvidas, é só me chamar! 😊`;
            if (sock?.sendWithTyping) {
                await sock.sendWithTyping(jid, { text: msg });
            } else if (sock?.sendMessage) {
                await sock.sendMessage(jid, { text: msg });
            }
            console.log(`[⏰ TIMEOUT] Sessão encerrada por inatividade: ${jid}`);
        } catch (e) {
            console.error(`[⏰ TIMEOUT] Erro ao encerrar sessão de ${jid}:`, e);
        }
    }, INACTIVITY_MS);
    inactivityTimers.set(jid, timer);
}

async function getPersistentState(remoteJid: string) {
    const { data, error } = await masterSupabase
        .from('chat_sessions')
        .select('state, raw_state')
        .eq('instance_slug', config.id)
        .eq('remote_jid', remoteJid)
        .single();
    
    if (error || !data) return { state: 'START' };
    return { state: data.state, ...data.raw_state };
}

async function savePersistentState(remoteJid: string, stateObj: any) {
    const { state, ...raw_state } = stateObj;
    await masterSupabase
        .from('chat_sessions')
        .upsert({
            instance_slug: config.id,
            remote_jid: remoteJid,
            state: state,
            raw_state: raw_state,
            updated_at: new Date().toISOString()
        }, { onConflict: 'instance_slug,remote_jid' });
}

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState(config.sessionFolder || `sessions/${config.id}`);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }) as any,
        printQRInTerminal: false,
        browser: Browsers.macOS('Chrome'),
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 0,
    });

    const supabase = createClient(config.supabaseUrl, config.supabaseKey);
    (sock as any).supabase = supabase;

    // Função auxiliar para enviar mensagem com "falso digitando" mais rápido
    const sendWithTyping = async (jid: string, content: any, options: any = {}) => {
        try {
            typingContacts.add(jid);
            await sock.presenceSubscribe(jid);
            await sock.sendPresenceUpdate('available', jid);
            await delay(100);
            
            await sock.sendPresenceUpdate('composing', jid);
            
            const text = content.text || '';
            // Digitação mais rápida: 15ms por caractere, entre 0.5s e 2s
            const typingTime = Math.max(500, Math.min(text.length * 15, 2000));
            await delay(typingTime);
            
            await sock.sendPresenceUpdate('paused', jid);
            await delay(150);
            return await sock.sendMessage(jid, content, options);
        } catch (e) {
            if (sock?.sendMessage) {
                return await sock.sendMessage(jid, content, options);
            }
        } finally {
            typingContacts.delete(jid);
        }
    };

    // Anexa ao global para o webhook usar
    (sock as any).sendWithTyping = sendWithTyping;

    globalSock = sock;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
            latestQR = qr;
            console.log(`[📱 ${config.id}] Novo QR Code gerado.`);
            qrcode.generate(qr, { small: true });
            // Persiste QR no Supabase para Edge Function externa
            try {
                const qrBase64 = await QRCode.toDataURL(qr, { scale: 12 });
                const { error: qrErr } = await supabase.from('whatsapp_status').upsert({
                    id: config.id, status: 'QR_READY',
                    qr_code: qr, qr_data: qrBase64,
                    updated_at: new Date().toISOString()
                }, { onConflict: 'id' });
                if (qrErr) console.error('[QR-ERR ' + config.id + '] ' + qrErr.message);
                else console.log('[QR-SYNC ' + config.id + '] QR salvo em ' + config.supabaseUrl);
            } catch (qrEx: any) {
                console.error('[QR-ERR ' + config.id + '] ' + qrEx?.message);
            }
        }

        if (connection === 'close') {
            const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log(`[⚡ ${config.id}] Conexão fechada. Reconectando: ${shouldReconnect}`);
            
            if (reminderInterval) {
                clearInterval(reminderInterval);
                reminderInterval = null;
            }

            if (statusCode === DisconnectReason.loggedOut) {
                console.log(`[🚪 ${config.id}] Logout detectado. Limpando sessão e reiniciando...`);
                const sessionPath = path.resolve(config.sessionFolder || `sessions/${config.id}`);
                try {
                    if (fs.existsSync(sessionPath)) {
                        fs.rmSync(sessionPath, { recursive: true, force: true });
                    }
                } catch (e) {}
                
                // Força a reconexão para gerar um novo QR Code
                console.log(`[🔄 ${config.id}] Iniciando nova tentativa de conexão para gerar QR...`);
                setTimeout(connectToWhatsApp, 5000);
            } else if (shouldReconnect) {
                setTimeout(connectToWhatsApp, 3000);
            }
        } else if (connection === 'open') {
            latestQR = '';
            console.log(`[✅ ${config.id}] Conexão estabelecida com sucesso!`);
            globalSock = sock;
            
            if (!reminderInterval) {
                reminderInterval = startReminders(config, sock);
            }

            try {
                await masterSupabase.from('instances').update({ 
                    last_connection: new Date().toISOString() 
                }).eq('slug', config.id);
            } catch (e) {
                console.error(`[⚠️ ${config.id}] Falha ao atualizar timestamp no banco master`);
            }
            // Atualiza status de conexão no Supabase
            try {
                await supabase.from('whatsapp_status').upsert({
                    id: config.id, status: 'CONNECTED',
                    qr_code: null, qr_data: null,
                    updated_at: new Date().toISOString()
                }, { onConflict: 'id' });
            } catch (_e) {}
        }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async (m) => {
        console.log(`[DEBUG MSG UPSERT] type: ${m.type}, messages length: ${m.messages?.length}`);
        // ✅ Só processa mensagens novas (type 'notify'), ignora histórico
        if (m.type !== 'notify') return;
        if (!m.messages || m.messages.length === 0) return;
        const msg = m.messages[0];
        if (!msg || !msg.message || msg.key.remoteJid === 'status@broadcast') return;

        // Se a instância estiver configurada para não responder mensagens (apenas API / ponte)
        if (config.disableBot) {
            console.log(`[🤖 ${config.id}] Bot desativado (apenas API/ponte). Mensagem recebida de ${msg.key.remoteJid} ignorada.`);
            return;
        }

        // 🛡️ Wrapper de segurança: captura qualquer erro e loga sem matar o processo
        try {

        // 🚫 BLOQUEIO DE GRUPOS E COMUNIDADES: Só processa se for chat privado
        if (!msg.key.remoteJid?.endsWith('@s.whatsapp.net') && !msg.key.remoteJid?.endsWith('@lid')) {
            return;
        }

        // Evita processar a mesma mensagem duas vezes
        const msgId = msg.key.id;
        if (!msgId) return;
        if (processedMessages.has(msgId)) return;
        processedMessages.add(msgId);
        setTimeout(() => processedMessages.delete(msgId!), 60000); // Limpa após 1 minuto
        
        const remoteJid = msg.key.remoteJid;
        if (!remoteJid) return;

        let incomingText = (msg.message.conversation || msg.message.extendedTextMessage?.text || '').trim();

        // ── COMANDO DA ATENDENTE (atendimento finalizado) ──
        // Se a mensagem partiu de você (dona) e for o comando, reseta o estado do cliente
        if (msg.key.fromMe) {
            const cmd = incomingText.toLowerCase();
            if (cmd === 'atendimento finalizado') {
                cancelInactivityTimer(remoteJid); // cancela timer de inatividade do cliente
                await savePersistentState(remoteJid, { state: 'START' });
                await sock.sendMessage(remoteJid, { text: '🔄 *Atendimento finalizado. O bot voltará a te atender agora.*' });
                console.log(`[🔄 ${config.id}] Bot resetado manualmente para ${remoteJid}`);
            }
            return; // Não processa mensagens próprias como mensagens de cliente
        }

        // Bloqueia se o bot estiver atualmente digitando para este jid (evita responder enquanto o bot digita)
        if (typingContacts.has(remoteJid)) {
            console.log(`[🚫 ${config.id}] Mensagem de ${remoteJid} ignorada porque o bot está digitando.`);
            return;
        }

        console.log(`[📥 MENSAGEM] De ${remoteJid}: "${incomingText}"`);

        let userPhone = '';
        if (remoteJid.endsWith('@lid')) {
            const senderPn = (msg.key as any).senderPn?.split('@')[0];
            const remoteJidAlt = (msg.key as any).remoteJidAlt?.split('@')[0];
            const resolvedWa = await sock.onWhatsApp(remoteJid);
            const resolvedJid = resolvedWa?.[0]?.jid?.split('@')[0];
            const participant = msg.key.participant || msg.message?.extendedTextMessage?.contextInfo?.participant;
            
            userPhone = remoteJidAlt || senderPn || resolvedJid || participant?.split('@')[0] || remoteJid.split('@')[0] || '';
        } else {
            userPhone = remoteJid.split('@')[0] || '';
        }
        userPhone = userPhone.replace(/\D/g, '');

        if (!incomingText) return;

        const stateKey = remoteJid;
        let rawState = await getPersistentState(stateKey);

        // Renova o timer de inatividade a cada mensagem do cliente
        resetInactivityTimer(remoteJid, sock);

        const setState = async (newState: any) => {
            await savePersistentState(stateKey, newState);
        };



        const sendMsg = async (text: string) => {
            try {
                if (sock && (sock as any).sendWithTyping) {
                    await (sock as any).sendWithTyping(remoteJid, { text });
                } else if (sock?.sendMessage) {
                    await sock.sendMessage(remoteJid, { text });
                }
            } catch (sendErr: any) {
                console.error(`[❌ ${config.id}] Erro ao enviar msg para ${remoteJid}:`, sendErr?.message || sendErr);
                // Tentativa final direta
                try { await sock.sendMessage(remoteJid, { text }); } catch (_) {}
            }
        };

        const sendDoc = async (url: string, fileName: string) => {
            if (sock) {
                // Ajusta link do Dropbox para download direto se necessário
                const directUrl = url.replace('dl=0', 'dl=1').replace('www.dropbox.com', 'dl.dropboxusercontent.com');
                await sock.sendMessage(remoteJid, {
                    document: { url: directUrl },
                    mimetype: 'application/pdf',
                    fileName: fileName
                });
            }
        };

        const currentState = rawState.state;

        // Bloqueio se estiver em atendimento humano
        if (currentState === 'WAITING_HUMAN') {
            console.log(`[👤 ${config.id}] Cliente ${userPhone} em atendimento humano. Bot silenciado.`);
            return;
        }

        // Helper: monta welcome limpo (remove qualquer "ola teste" residual do banco)
        const getWelcomeMessage = () => {
            let welcome = config.messages?.welcome || `Bem-vindo à ${config.name}!`;
            // Remove "ola teste" / "olá teste" que ficou salvo no banco por engano
            if (welcome.toLowerCase().includes('ola teste') || welcome.toLowerCase().includes('olá teste') || welcome.trim().toLowerCase() === 'ola teste') {
                welcome = `✨ *ESTUDIO DYOLI GODIM* ✨\n\nOlá! 💗 Seja muito bem-vindo(a)!\n\n🌸 Tattoo • Piercing • Micropigmentação • Manicure\n\n${SEPARATOR}\nCOMO POSSO TE AJUDAR HOJE?`;
            }
            return formatMsg(welcome, { empresa: config.name, servicos_extra: config.welcomeExtra });
        };

        // ── Boas-vindas para saudações ou estado inicial ──
        const greetings = ['oi', 'olá', 'ola', 'bom dia', 'boa tarde', 'boa noite', 'menu', 'voltar'];
        if (greetings.includes(incomingText.toLowerCase()) || currentState === 'START') {
            await sendMsg(getWelcomeMessage());
            await setState({ state: 'MENU' });
            return;
        }

        // ── MENU PRINCIPAL ──
        if (currentState === 'MENU') {
            // Verifica se há um menu dinâmico configurado
            const menuItems = config.menu || [];
            const dynamicItem = menuItems.find((item: any) => item.key === incomingText);

            if (dynamicItem) {
                switch (dynamicItem.action) {
                    case 'schedule': incomingText = '2'; break;
                    case 'appointments': incomingText = '3'; break;
                    case 'human': incomingText = '4'; break;
                    case 'faq': incomingText = '5'; break;
                    case 'link': {
                        const url = dynamicItem.value || config.websiteUrl;
                        await sendMsg(`Clique no link abaixo para acessar:\n\n${url}`);
                        await setState({ state: 'START' });
                        return;
                    }
                    case 'text': {
                        await sendMsg(dynamicItem.value || 'Opção selecionada.');
                        await setState({ state: 'START' });
                        return;
                    }
                }
            }

            switch (incomingText) {
                case '1': { // Agendar pelo site
                    await sendMsg(
                        `🔗 *AGENDAR PELO SITE*\n\n${SEPARATOR}\n\n` +
                        `Reserve seu horário com facilidade:\n\n` +
                        `${config.websiteUrl}\n\n${SEPARATOR}`
                    );
                    await setState({ state: 'START' });
                    break;
                }

                case '2': { // Agendar por aqui
                    await sendMsg(`Buscando procedimentos disponíveis... ⏳`);
                    try {
                        let servicos: any[] = [];
                        try {
                            const res = await lovable.listarServicos();
                            servicos = res.data || res.services || res.servicos || (Array.isArray(res) ? res : []);
                        } catch (fnErr) {
                            console.log('Função bot-servicos falhou, tentando busca direta nas tabelas...');
                            
                            // Tenta buscar em 'procedures'
                            let { data: dbServices, error: dbErr } = await (sock as any).supabase
                                .from('procedures')
                                .select('*');
                            
                            console.log(`[🔎 ${config.id}] Busca em 'procedures':`, { count: dbServices?.length, error: dbErr?.message });
                            
                            // Se não achar nada, tenta 'services'
                            if (!dbServices || dbServices.length === 0) {
                                console.log(`[🔎 ${config.id}] Tentando 'services'...`);
                                const { data: srvData } = await (sock as any).supabase
                                    .from('services')
                                    .select('*');
                                dbServices = srvData;
                            }

                            // Se ainda nada, tenta 'procedure' (singular)
                            if (!dbServices || dbServices.length === 0) {
                                console.log(`[🔎 ${config.id}] Tentando 'procedure'...`);
                                const { data: prData } = await (sock as any).supabase
                                    .from('procedure')
                                    .select('*');
                                dbServices = prData;
                            }

                             // Se ainda nada, tenta 'service' (singular)
                             if (!dbServices || dbServices.length === 0) {
                                console.log(`[🔎 ${config.id}] Tentando 'service'...`);
                                const { data: sData } = await (sock as any).supabase
                                    .from('service')
                                    .select('*');
                                dbServices = sData;
                            }
                            
                            servicos = dbServices || [];
                        }
                        
                        if (servicos.length === 0) {
                            await sendMsg('Desculpe, não encontrei nenhum procedimento disponível no momento. 😔');
                            await setState({ state: 'START' });
                            return;
                        }

                        // Agrupar por categorias
                        const categories = [...new Set(servicos.map((s: any) => s.categoria || 'Outros'))];
                        
                        // Adição especial para Dyoli
                        if (config.id === 'dyoli' && !categories.includes('Unhas')) {
                            categories.push('Unhas');
                        }

                        let listMsg = `✨ *CATEGORIAS* ✨\n\n${SEPARATOR}\n`;
                        categories.forEach((cat: string, i: number) => {
                            listMsg += `*${i+1}.* ${cat}\n`;
                        });

                        listMsg += `\n${SEPARATOR}\n_Digite o número da categoria ou *0* para voltar._`;
                        await setState({ state: 'SELECT_CATEGORY', categories, servicos });
                        await sendMsg(listMsg);
                    } catch (err) {
                        console.error('Erro ao listar serviços:', err);
                        await sendMsg('Erro ao buscar serviços. Tente novamente mais tarde.');
                    }
                    break;
                }

                case '3': { // Ver meus agendamentos
                    try {
                        const phone = userPhone;
                        const res = await lovable.meusAgendamentos(phone);
                        const agendamentos = res.data || [];

                        if (agendamentos.length === 0) {
                            await sendMsg(`Você ainda não possui agendamentos no seu número *${phone}*. 🌸`);
                        } else {
                            let msg = `📅 *SEUS AGENDAMENTOS*\n\n${SEPARATOR}\n`;
                            agendamentos.forEach((a: any) => {
                                msg += `✨ *${a.services?.name || 'Serviço'}*\n📅 ${a.date}\n🕐 ${a.time}\n\n`;
                            });
                            msg += SEPARATOR;
                            await sendMsg(msg);
                        }
                    } catch (err) {
                        await sendMsg('Erro ao buscar seus agendamentos. Tente novamente mais tarde.');
                    }
                    await setState({ state: 'START' });
                    break;
                }

                case '4': { // Falar com Dyoli
                    await sendMsg(`Transferindo para atendimento humano... 📞\n\nEm breve você será atendido!`);
                    await setState({ state: 'WAITING_HUMAN' });
                    break;
                }

                case '5': { // Agendamento simplificado
                    const simpleUrl = config.websiteUrl.endsWith('/')
                        ? `${config.websiteUrl}simplificada`
                        : `${config.websiteUrl}/simplificada`;
                    await sendMsg(
                        `🚀 *AGENDAMENTO SIMPLIFICADO*\n\n${SEPARATOR}\n\n` +
                        `Agende em poucos cliques:\n\n` +
                        `${simpleUrl}\n\n${SEPARATOR}`
                    );
                    await setState({ state: 'START' });
                    break;
                }

                case '6': { // Cuidados Pós-Procedimento
                    const aftercareMsg = `✨ *CUIDADOS PÓS-PROCEDIMENTO* ✨\n\n${SEPARATOR}\n` +
                        `Selecione o procedimento para receber o guia em PDF:\n\n` +
                        `*1.* Reconstrução de lóbulo com TCA\n` +
                        `*2.* Piercing / Perfuração\n` +
                        `*3.* Piercing Íntimo\n` +
                        `*4.* Micropigmentação Labial\n` +
                        `*5.* Micropigmentação Sobrancelha\n` +
                        `*6.* Tatuagem (Em breve)\n\n` +
                        `${SEPARATOR}\n_Digite o número ou *0* para voltar._`;
                    await sendMsg(aftercareMsg);
                    await setState({ state: 'SELECT_AFTERCARE' });
                    break;
                }

                default:
                    await sendMsg('Opção inválida. Digite o número da opção desejada (1 a 6).');
            }
            return;
        }

        // ── ETAPA 0: Escolha da categoria ──
        if (currentState === 'SELECT_CATEGORY') {
            if (incomingText === '0') { 
                await sendMsg(getWelcomeMessage());
                await setState({ state: 'MENU' });
                return;
            }

            const categories = rawState.categories || [];
            const servicos = rawState.servicos || [];
            const idx = parseInt(incomingText) - 1;
            const category = categories[idx];

            if (!category) {
                await sendMsg('Categoria inválida. Digite o número da opção ou *0* para voltar.');
                return;
            }

            // Caso especial: Unhas para Dyoli
            if (config.id === 'dyoli' && category === 'Unhas') {
                await sendMsg(`💅 *UNHAS - Zelia Kad*\n\nPara agendar serviços de unhas, por favor entre em contato diretamente com a Zelia no link abaixo:\n\nhttps://wa.me/554899171918`);
                await setState({ state: 'START' });
                return;
            }

            // Caso especial: Tatuagem para Dyoli (Pular lista de serviços e ir para Anamnese)
            if (config.id === 'dyoli' && category.toLowerCase().includes('tatuag')) {
                await sendMsg(
                    `🎨 *TATUAGEM - Dyoli Godim*\n\n` +
                    `Que legal que você tem interesse em uma tatuagem! 💖\n\n` +
                    `Para sua segurança e para darmos continuidade, precisamos que você preencha nossa *FICHA DE ANAMNESE*:\n\n` +
                    `📝 *SAÚDE E SEGURANÇA:*\n` +
                    `Você possui alergia ou alguma dessas condições: Gravidez, Diabetes, Problemas Cardíacos, Circulatórios ou Respiratórios, Asma, Câncer, Herpes ou Doenças Infectocontagiosas? Faz uso de medicação contínua?\n\n` +
                    `👉 *Descreva sua situação abaixo* ou digite *"Não"* caso não possua nada.`
                );
                await setState({ state: 'TATTOO_ANAMNESE', isTattooFlow: true });
                return;
            }

            const filteredServices = servicos.filter((s: any) => (s.categoria || 'Outros') === category);
            
            let listMsg = `✨ *${category.toUpperCase()}* ✨\n\n${SEPARATOR}\n`;
            filteredServices.forEach((s: any, i: number) => {
                const nome = s.nome || s.name || 'Procedimento';
                const valor = s.preco || s.price || 0;
                const precoFormatado = parseFloat(valor).toFixed(2).replace('.', ',');
                listMsg += `*${i+1}.* ${nome} — R$ ${precoFormatado}\n`;
            });

            listMsg += `\n${SEPARATOR}\n_Digite o número do procedimento ou *0* para voltar._`;
            await setState({ state: 'SELECT_SERVICE', servicos: filteredServices, categories, allServices: servicos });
            await sendMsg(listMsg);
            return;
        }

        // ── ETAPA 1: Escolha do serviço ──
        if (currentState === 'SELECT_SERVICE') {
            if (incomingText === '0') { 
                // Se veio de categorias, volta para categorias
                if (rawState.categories && rawState.allServices) {
                    let listMsg = `✨ *CATEGORIAS* ✨\n\n${SEPARATOR}\n`;
                    rawState.categories.forEach((cat: string, i: number) => {
                        listMsg += `*${i+1}.* ${cat}\n`;
                    });
                    listMsg += `\n${SEPARATOR}\n_Digite o número da categoria ou *0* para voltar._`;
                    await setState({ state: 'SELECT_CATEGORY', categories: rawState.categories, servicos: rawState.allServices });
                    await sendMsg(listMsg);
                    return;
                }
                await sendMsg(getWelcomeMessage());
                await setState({ state: 'MENU' }); 
                return; 
            }
            
            const servicos = rawState.servicos || [];

            const idx = parseInt(incomingText) - 1;
            const servico = servicos[idx];
            if (!servico) {
                await sendMsg('Serviço inválido. Digite o número da opção ou *0* para voltar.');
                return;
            }

            const nome = servico.nome || servico.name || 'Procedimento';
            const valor = servico.preco || servico.price || 0;
            const preco = parseFloat(valor).toFixed(2).replace('.', ',');

            // Normalização para busca de Anamnese
            const normalizedNome = nome.normalize('NFD').replace(/[\u0300-\u036f]/g, "").toLowerCase();
            const category = (servico.category || servico.categoria || '').normalize('NFD').replace(/[\u0300-\u036f]/g, "").toLowerCase();

            // --- GATILHO DE ANAMNESE ANTECIPADO ---
            if (category.includes('piercing') || category.includes('micro') || normalizedNome.includes('piercing') || normalizedNome.includes('micro')) {
                
                // Aviso de Aciclovir se for Labial
                if (normalizedNome.includes('labial')) {
                    await sendMsg(
                        `⚠️ *AVISO IMPORTANTE (Micropigmentação Labial)*\n\n` +
                        `Para sua segurança e melhor cicatrização, é obrigatório o uso de *Aciclovir (8/8h)* iniciando 3 dias antes do procedimento.\n\n` +
                        `Você confirma que seguirá esta recomendação?`
                    );
                }

                const anamneseMsg = 
                    `📋 *FICHA DE SAÚDE*\n\n` +
                    `Para prosseguir, por favor me informe:\n` +
                    `• Você possui alguma alergia?\n` +
                    `• Tem algum problema de saúde (coração, asma, diabetes, etc)?\n` +
                    `• Toma algum remédio ou está grávida?\n\n` +
                    `_Pode escrever tudo em uma única mensagem._`;
                
                await sendMsg(anamneseMsg);
                await setState({ ...rawState, state: 'TATTOO_ANAMNESE', servico });
                return;
            }

            await sendMsg(
                `✨ *${nome.toUpperCase()}*\n` +
                `💰 Valor: R$ ${preco}\n\n` +
                `${SEPARATOR}\n\n` +
                `📅 Para qual *data* você quer agendar?\n\n` +
                `Digite no formato *DD/MM* (ex: 10/05)\n` +
                `ou responda *Hoje* ou *Amanhã*.\n\n` +
                `_Digite *0* para voltar._`
            );
            await setState({ state: 'SELECT_DATE', servico });
            return;
        }

        // ── ETAPA 2: Escolha da data ──
        if (currentState === 'SELECT_DATE') {
            if (incomingText === '0') { 
                await sendMsg(getWelcomeMessage());
                await setState({ state: 'MENU' });
                return;
            }

            let dataBR = incomingText.trim();
            let dataISO = '';
            const hoje = new Date();

            // Helper para formatar data local (Brasil) sem fuso
            const getBrazilDate = (d: Date) => {
                // Formata para YYYY-MM-DD no fuso de SP (en-CA retorna YYYY-MM-DD)
                const iso = d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
                const [y, m, day] = iso.split('-');
                return { iso, br: `${day}/${m}` };
            };

            if (dataBR.toLowerCase() === 'hoje') {
                const res = getBrazilDate(hoje);
                dataISO = res.iso;
                dataBR = res.br;
            } else if (dataBR.toLowerCase() === 'amanhã' || dataBR.toLowerCase() === 'amanha') {
                const amanha = new Date(hoje);
                amanha.setDate(hoje.getDate() + 1);
                const res = getBrazilDate(amanha);
                dataISO = res.iso;
                dataBR = res.br;
            } else {
                // Aceita DD/MM ou DD/MM/YYYY
                const match = dataBR.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/);
                if (!match || !match[1] || !match[2]) {
                    await sendMsg('Data inválida. Digite no formato *DD/MM* (ex: 10/05), *Hoje* ou *Amanhã*.');
                    return;
                }
                const dia = match[1].padStart(2, '0');
                const mes = match[2].padStart(2, '0');
                const ano = match[3] || hoje.getFullYear().toString();
                dataISO = `${ano}-${mes}-${dia}`;
                dataBR = `${dia}/${mes}`;
            }

            await sendMsg(`Buscando horários disponíveis para *${dataBR}*... ⏳`);
            try {
                if (!rawState.servico?.id) {
                    await sendMsg('Erro: Serviço não identificado. Por favor, recomece o agendamento.');
                    await setState({ state: 'START' });
                    return;
                }
                
                let horarios: string[] = [];
                try {
                    const res = await lovable.horariosDisponiveis(rawState.servico.id, dataISO);
                    console.log(`[🔎 ${config.id}] Horários para ${dataISO}:`, JSON.stringify(res));
                    const hRaw = Array.isArray(res) ? res : (res.horarios_disponiveis || res.horarios || res.servicos || res.data || []);

                    horarios = (Array.isArray(hRaw) ? hRaw : []).map(h => {
                        if (typeof h === 'string') return h;
                        return h.horario || h.hora || String(h);
                    });

                    console.log(`[🔎 ${config.id}] Horários processados:`, horarios.length, horarios);
                } catch (fnErr: any) {
                    console.error(`[❌ ${config.id}] Função bot-horarios falhou:`, fnErr.message || fnErr);
                    console.log('Função bot-horarios falhou, calculando via banco...');
                    // Fallback: Busca horas de funcionamento e agendamentos existentes
                    const targetDate = new Date(dataISO + 'T12:00:00');
                    const weekday = targetDate.getDay();

                    const { data: bHours } = await (sock as any).supabase
                        .from('business_hours')
                        .select('*')
                        .eq('weekday', weekday)
                        .single();

                    if (!bHours || bHours.closed) {
                        horarios = [];
                    } else {
                        // Gera horários de hora em hora
                        const start = parseInt(bHours.open_time.split(':')[0]);
                        const end = parseInt(bHours.close_time.split(':')[0]);
                        let possibleSlots = [];
                        for (let h = start; h < end; h++) {
                            possibleSlots.push(`${String(h).padStart(2, '0')}:00`);
                        }

                        // Busca agendamentos do dia
                        const { data: appointments } = await (sock as any).supabase
                            .from('appointments')
                            .select('time')
                            .eq('date', dataISO)
                            .neq('status', 'cancelado');

                        const takenTimes = (appointments || []).map((a: any) => a.time);
                        horarios = possibleSlots.filter(s => !takenTimes.includes(s));
                    }
                }

                if (!horarios || horarios.length === 0) {
                    await sendMsg(
                        `Não há horário disponível pra essa data ${dataBR}\n\n` +
                        `*DIGITE OUTRA DATA*\n\n` +
                        `Ou *0* pra voltar ao menu anterior`
                    );
                    return;
                }

                let horariosMsg = `🕐 *HORÁRIOS DISPONÍVEIS — ${dataBR}*\n\n${SEPARATOR}\n`;
                horarios.forEach((hora: string, i: number) => {
                    horariosMsg += `*${i+1}.* ${hora}\n`;
                });
                horariosMsg += `\n${SEPARATOR}\n_Digite o número do horário ou *0* para mudar a data._`;

                await setState({ ...rawState, state: 'SELECT_TIME', dataISO, dataBR, horarios });
                await sendMsg(horariosMsg);
            } catch (err: any) {
                console.error('Erro ao buscar horários:', err);
                await sendMsg(`Erro ao buscar horários. Tente novamente ou escolha outra data.`);
            }
            return;
        }

        // ── ETAPA 3: Escolha do horário → Resumo do agendamento ──
        if (currentState === 'SELECT_TIME') {
            if (incomingText === '0') {
                await sendMsg(
                    `📅 Para qual *data* você quer agendar?\n\n` +
                    `Digite no formato *DD/MM* ou *Hoje* / *Amanhã*.\n\n` +
                    `_Digite *0* para voltar ao menu._`
                );
                await setState({ ...rawState, state: 'SELECT_DATE' });
                return;
            }

            const idx = parseInt(incomingText) - 1;
            const horarioSelecionado = rawState.horarios?.[idx];
            if (horarioSelecionado === undefined || horarioSelecionado === null || isNaN(idx)) {
                await sendMsg('Horário inválido. Digite o número ou *0* para mudar a data.');
                return;
            }

            const hora = typeof horarioSelecionado === 'string'
                ? horarioSelecionado
                : (horarioSelecionado.horario || horarioSelecionado.hora || String(horarioSelecionado));

            const servico = rawState.servico;
            const nomeServico = servico.nome || servico.name || 'Procedimento';
            
            // Normalização para busca (remove acentos e deixa minúsculo)
            const normalizedNome = nomeServico.normalize('NFD').replace(/[\u0300-\u036f]/g, "").toLowerCase();
            const category = (servico.category || servico.categoria || '').normalize('NFD').replace(/[\u0300-\u036f]/g, "").toLowerCase();

            const valor = servico.preco || servico.price || 0;
            const preco = parseFloat(valor).toFixed(2).replace('.', ',');

            await sendMsg(
                `✅ *RESUMO DO AGENDAMENTO*\n\n${SEPARATOR}\n\n` +
                `🎨 *Serviço:* ${nomeServico}\n` +
                `📅 *Data:* ${rawState.dataBR}\n` +
                `🕐 *Horário:* ${hora}\n` +
                `💰 *Valor:* R$ ${preco}\n\n` +
                `${SEPARATOR}\n\n` +
                `Para prosseguir, me diga seu *nome completo*:\n` +
                `_(ou *0* para cancelar)_`
            );

            await setState({ ...rawState, state: 'GET_NAME', hora });
            return;
        }

        // ── ETAPA 4: Coleta nome e pergunta CPF ──
        if (currentState === 'GET_NAME') {
            if (incomingText === '0') { 
                await sendMsg(getWelcomeMessage());
                await setState({ state: 'MENU' });
                return;
            }

            const nome = incomingText.trim();
            const { servico, dataISO, dataBR, hora } = rawState;

            if (nome.length < 3) {
                await sendMsg('Por favor, informe seu *nome completo*.');
                return;
            }

            await sendMsg(
                `Perfeito, ${nome}! Agora, por favor, me informe o seu *CPF* (apenas números) para podermos gerar a chave PIX do seu agendamento.\n\n` +
                `_Digite *0* para cancelar._`
            );

            await setState({ ...rawState, state: 'GET_CPF', nome });
            return;
        }

        // ── ETAPA 4.1: Coleta CPF e pergunta forma de pagamento ──
        if (currentState === 'GET_CPF') {
            if (incomingText === '0') { 
                await sendMsg(getWelcomeMessage());
                await setState({ state: 'MENU' });
                return;
            }

            let cpf = incomingText.replace(/\D/g, '');
            if (cpf.length !== 11) {
                await sendMsg('CPF inválido. Por favor, digite apenas os 11 números do seu CPF.');
                return;
            }

            const { servico, nome, dataISO, dataBR, hora } = rawState;
            const valorTotal = parseFloat(servico.preco || servico.price || 0);

            // Se o valor for 0, finaliza o agendamento direto sem PIX
            if (valorTotal <= 0) {
                try {
                    const whatsapp = userPhone;
                    const apptData = {
                        instance_slug: config.id,
                        customer_whatsapp: whatsapp,
                        customer_name: nome,
                        service_id: servico.id,
                        date: dataISO,
                        time: hora,
                        status: 'confirmado',
                        payment_method: 'cortesia',
                        amount: 0,
                        total_amount: 0,
                        anamnese: rawState.anamnese // Adiciona a anamnese ao agendamento
                    };

                    console.log(`[💾 EDGE FUNCTION] Enviando agendamento cortesia para bot-agendar...`);
                    try {
                        const response = await lovable.agendar({
                            whatsapp: userPhone,
                            nome: nome,
                            servico_id: servico.id,
                            data: dataISO,
                            horario: hora,
                            forma_pagamento: 'cortesia',
                            anamnese: rawState.anamnese // Passa a anamnese junto
                        } as any);
                        console.log(`[✅ EDGE FUNCTION] Agendamento salvo com sucesso.`);
                    } catch (err: any) {
                        console.error(`[❌ EDGE FUNCTION ERROR] Falha ao agendar:`, err.message);
                        // Fallback local direto no banco se a função falhar
                        const apptData = {
                            customer_whatsapp: userPhone,
                            customer_name: nome,
                            service_id: servico.id,
                            date: dataISO,
                            time: hora,
                            status: 'confirmado',
                            payment_method: 'cortesia',
                            anamnese: rawState.anamnese
                        };
                        await (sock as any).supabase.from('appointments').insert([apptData]);
                    }

                    // --- NOVO: Gera a anamnese para Cortesia ---
                    console.log(`[🔎 DEBUG] Verificando dados para PDF: Nome=${nome}, CPF=${cpf}, TemAnamnese=${!!rawState.anamnese}`);
                    
                    if (rawState.anamnese) {
                        console.log(`[📄 PDF] Iniciando processo de PDF para Cortesia...`);
                        await saveAnamnesisRecord(rawState, nome, userPhone, cpf);
                    } else {
                        console.warn(`[⚠️ PDF] Abortando PDF: rawState.anamnese está vazio.`);
                    }

                    const msgSucesso = `✅ *AGENDAMENTO CONFIRMADO!*\n\n${SEPARATOR}\n\n` +
                        `Tudo certo, *${nome}*!\nSeu horário está reservado (Cortesía):\n\n` +
                        `✂️ *Serviço:* ${servico.nome || servico.name}\n📅 *Data:* ${dataBR}\n🕐 *Horário:* ${hora}\n\n` +
                        `${SEPARATOR}\n_Te esperamos no estúdio! ✨_`;

                    await sendMsg(msgSucesso);
                    await setState({ state: 'START' });
                } catch (e) {
                    await sendMsg('Erro ao finalizar agendamento. Tente novamente.');
                    await setState({ state: 'START' });
                }
                return;
            }

            // Se houver anamnese preenchida (para serviços PAGO), gera o PDF agora que temos Nome e CPF
            if (rawState.anamnese) {
                saveAnamnesisRecord(rawState, nome, userPhone, cpf).catch(err => console.error('Erro ao gerar PDF de anamnese:', err));
            }

            const total = valorTotal.toFixed(2).replace('.', ',');
            
            let sinalValor = 50;
            let sinalLabel = "Sinal fixo de *R$ 50,00*";
            
            if (valorTotal <= 100) {
                sinalValor = valorTotal * 0.2;
                sinalLabel = `Sinal de 20% (*R$ ${sinalValor.toFixed(2).replace('.', ',')}*)`;
            }

            await sendMsg(
                `Ótimo! Para confirmar sua vaga, precisamos que você realize o pagamento via PIX.\n\n` +
                `Como você prefere pagar?\n\n` +
                `*1.* ${sinalLabel} e o restante no dia.\n` +
                `*2.* Valor Total (R$ ${total}).\n\n` +
                `_Digite *1* ou *2*, ou *0* para cancelar._`
            );

            await setState({ ...rawState, state: 'SELECT_PAYMENT_TYPE', cpf, sinalValor });
            return;
        }

        // ── ETAPA 5: Seleciona pagamento e gera PIX ──
        if (currentState === 'SELECT_PAYMENT_TYPE') {
            if (incomingText === '0') { 
                await sendMsg(getWelcomeMessage());
                await setState({ state: 'MENU' });
                return;
            }

            if (incomingText !== '1' && incomingText !== '2') {
                await sendMsg('Por favor, digite *1* para Sinal ou *2* para Valor Total.');
                return;
            }

            const { servico, dataISO, dataBR, hora, nome, sinalValor } = rawState;
            const valorTotal = parseFloat(servico.preco || servico.price || 0);
            
            let sinalCalculado = sinalValor || 50;
            if (!rawState.sinalValor && valorTotal <= 100) {
                sinalCalculado = valorTotal * 0.2;
            }
            
            const valorCobrado = incomingText === '1' ? sinalCalculado : valorTotal;

            if (!config.mercadopagoAccessToken) {
                await sendMsg("⚠️ Este estúdio ainda não configurou os pagamentos online. Seu agendamento será concluído com pagamento no local.");
                
                // Concluir igual antes sem pagar se não tiver token
                try {
                    const whatsapp = userPhone;
                    const { error: dbErr } = await (sock as any).supabase
                        .from('appointments')
                        .insert([{
                            customer_whatsapp: whatsapp,
                            customer_name: nome,
                            service_id: servico.id,
                            date: dataISO,
                            time: hora,
                            status: 'confirmado',
                            payment_method: 'recepcao',
                            amount: valorCobrado,
                            total_amount: valorTotal
                        }]);

                    const msgSucesso = `✅ *AGENDAMENTO CONFIRMADO!*\n\n${SEPARATOR}\n\n` +
                        `Tudo certo, *${nome}*!\nSeu horário está reservado:\n\n` +
                        `✂️ *Serviço:* ${servico.nome || servico.name}\n📅 *Data:* ${dataBR}\n🕐 *Horário:* ${hora}\n💰 *Valor:* R$ ${valorTotal.toFixed(2).replace('.', ',')}\n\n` +
                        `${SEPARATOR}\n_Te esperamos no estúdio! ✨_`;

                    await sendMsg(msgSucesso);
                    await setState({ state: 'START' });
                } catch (e) {
                    await sendMsg('Erro ao finalizar agendamento. Tente novamente.');
                    await setState({ state: 'START' });
                }
                return;
            }

            await sendMsg(`Gerando seu PIX Copia e Cola no valor de *R$ ${valorCobrado.toFixed(2).replace('.', ',')}*... Aguarde ⏳`);

            try {
                const { MercadoPagoConfig, Payment } = await import('mercadopago');
                const clientMP = new MercadoPagoConfig({ accessToken: config.mercadopagoAccessToken });
                const payment = new Payment(clientMP);

                const external_reference = `AGEN_${config.id}_${Date.now()}`;

                const [first_name, ...last_name_arr] = rawState.nome.split(' ');
                const last_name = last_name_arr.join(' ') || 'Cliente';

                const body = {
                    transaction_amount: Number(valorCobrado.toFixed(2)),
                    description: `Agendamento - ${config.name}`,
                    payment_method_id: 'pix',
                    external_reference,
                    payer: { 
                        email: 'binarioscompany@gmail.com',
                        first_name: first_name,
                        last_name: last_name,
                        identification: {
                            type: 'CPF',
                            number: rawState.cpf
                        }
                    }
                };

                // Log para verificar se o token está carregando (mostra só o início por segurança)
                const tokenCheck = config.mercadopagoAccessToken ? `${config.mercadopagoAccessToken.substring(0, 15)}...` : 'NÃO CARREGADO';
                console.log(`[📨 MP REQ ${config.id}] Token: ${tokenCheck} | Body:`, JSON.stringify(body));

                const resposta = await payment.create({ 
                    body,
                    requestOptions: { idempotencyKey: `idemp-${Date.now()}` }
                });

                const copiaECola = resposta.point_of_interaction?.transaction_data?.qr_code;

                await sendMsg(
                    `✅ PIX Gerado com sucesso!\n\n` +
                    `Copie o código abaixo e cole no seu banco (PIX Copia e Cola) para realizar o pagamento. ` +
                    `Assim que for confirmado, seu agendamento será efetivado automaticamente.\n\n` +
                    `_Você tem 10 minutos para pagar. Se desistir, digite *0*._`
                );
                
                if (copiaECola) {
                    await sendMsg(copiaECola);
                }

                // Salvar agendamento como pendente
                const whatsapp = userPhone;
                // Tenta salvar na master, senao vai na local
                const apptData = {
                    instance_slug: config.id,
                    customer_whatsapp: whatsapp,
                    customer_name: nome,
                    service_id: servico.id,
                    date: dataISO,
                    time: hora,
                    status: 'pendente', // IMPORTANTE
                    payment_method: 'pix',
                    amount: valorCobrado,
                    total_amount: valorTotal,
                    external_reference: external_reference
                };

                console.log(`[💾 EDGE FUNCTION] Enviando agendamento PIX pendente para bot-agendar...`);
                try {
                    const response = await lovable.agendar({
                        whatsapp: userPhone,
                        nome: nome,
                        servico_id: servico.id,
                        data: dataISO,
                        horario: hora,
                        forma_pagamento: 'pix',
                        anamnese: rawState.anamnese
                    } as any);
                    console.log(`[✅ EDGE FUNCTION] Agendamento PIX pendente salvo.`);
                } catch (err: any) {
                    console.error(`[❌ EDGE FUNCTION ERROR] Falha ao salvar PIX pendente:`, err.message);
                    // Fallback local
                    const apptData = {
                        customer_whatsapp: userPhone,
                        customer_name: nome,
                        service_id: servico.id,
                        date: dataISO,
                        time: hora,
                        status: 'pendente',
                        payment_method: 'pix',
                        amount: 0,
                        total_amount: valorCobrado,
                        anamnese: rawState.anamnese
                    };
                    await (sock as any).supabase.from('appointments').insert([apptData]);
                }

                await setState({ ...rawState, state: 'AWAITING_PAYMENT', payment_id: resposta.id, external_reference, valorPagamento: valorCobrado });

            } catch (err: any) {
                // Log detalhado para diagnóstico
                const errMsg = err?.message || String(err);
                const errCause = err?.cause?.message || '';
                const errStatus = err?.status || err?.statusCode || '';
                const errBody = JSON.stringify(err?.cause || err?.response || {});
                console.error(`[❌ PIX ERRO ${config.id}] status=${errStatus} msg="${errMsg}" cause="${errCause}" body=${errBody}`);
                await sendMsg(`Desculpe, ocorreu um erro ao gerar o PIX. Tente novamente mais tarde.\n\n_Código: ${errMsg.substring(0, 80)}_`);
                await setState({ state: 'START' });
            }
            return;
        }

        // ── ETAPA 6: Aguardando Pagamento ──
        if (currentState === 'AWAITING_PAYMENT') {
            if (incomingText === '0') {
                await sendMsg("Agendamento cancelado com sucesso.");
                await setState({ state: 'START' });
                return;
            }
            await sendMsg("⏳ Estamos aguardando a confirmação do seu pagamento.\nSe já pagou, o sistema confirmará automaticamente em alguns instantes.\n\nPara cancelar o agendamento, digite *0*.");
            return;
        }

        // ── Seleção de Cuidados Pós-Procedimento (PDF) ──
        if (currentState === 'SELECT_AFTERCARE') {
            if (incomingText === '0') {
                await setState({ state: 'START' });
                await sendMsg(getWelcomeMessage());
                await setState({ state: 'MENU' });
                return;
            }

            switch (incomingText) {
                case '1': {
                    await sendMsg("Gerando o guia de *Reconstrução de lóbulo com TCA*... Aguarde um instante. 📄");
                    await sendDoc(
                        "https://www.dropbox.com/scl/fi/1sbrkz0gwhh0rf60bn496/cuidados_tca_dyoli.pdf?rlkey=tqq8us61phzbjw34x4zzopp3h&st=11cxp73t&dl=1",
                        "Cuidados_Reconstrucao_Lobulo_TCA.pdf"
                    );
                    await sendMsg("Acabei de enviar o PDF acima! 🌸\n\nPrecisa de mais algum guia? Se não, digite *0* para voltar.");
                    break;
                }
                case '2': {
                    await sendMsg("Gerando o guia de *Piercing / Perfuração*... Aguarde um instante. 📄");
                    await sendDoc(
                        "https://www.dropbox.com/scl/fi/rf5xguudfledflhi5mv11/Recomenda-es-Piercing.pdf?rlkey=07fyqkt4akypg6m42b8jmkdbv&st=yevutw9x&dl=1",
                        "Guia_Pos_Piercing.pdf"
                    );
                    await sendMsg("Acabei de enviar o PDF acima! 🌸\n\nPrecisa de mais algum guia? Se não, digite *0* para voltar.");
                    break;
                }
                case '3': {
                    await sendMsg("Gerando o guia de *Piercing Íntimo*... Aguarde um instante. 📄");
                    await sendDoc(
                        "https://www.dropbox.com/scl/fi/qeoj1wkqf9cqxoregwptc/Recomenda-es-Piercing-ntimo.pdf?rlkey=sm8hdyahfwfqfej2v357sg5ck&st=yv94z72x&dl=1",
                        "Guia_Pos_Piercing_Intimo.pdf"
                    );
                    await sendMsg("Acabei de enviar o PDF acima! 🌸\n\nPrecisa de mais algum guia? Se não, digite *0* para voltar.");
                    break;
                }
                case '4': {
                    await sendMsg("Gerando o guia de *Micropigmentação Labial*... Aguarde um instante. 📄");
                    await sendDoc(
                        "https://www.dropbox.com/scl/fi/trt0a5zbdm2orinl6qoyy/Recomenda-es-Micropgmenta-o-Labial.pdf?rlkey=vjwxmirk424s5kf0b02v1pxzs&st=xe65qslk&dl=1",
                        "Guia_Micropigmentacao_Labial.pdf"
                    );
                    await sendMsg("Acabei de enviar o PDF acima! 🌸\n\nPrecisa de mais algum guia? Se não, digite *0* para voltar.");
                    break;
                }
                case '5': {
                    await sendMsg("Gerando o guia de *Micropigmentação Sobrancelha*... Aguarde um instante. 📄");
                    await sendDoc(
                        "https://www.dropbox.com/scl/fi/392frpc2seqh1kr4old1x/Recomenda-es-Micropgmenta-o-Sobrancelha.pdf?rlkey=qewe525xboxxziuta06tm7zaa&st=6ei8avzt&dl=1",
                        "Guia_Micropigmentacao_Sobrancelha.pdf"
                    );
                    await sendMsg("Acabei de enviar o PDF acima! 🌸\n\nPrecisa de mais algum guia? Se não, digite *0* para voltar.");
                    break;
                }
                case '6': {
                    await sendMsg("Este guia de Tatuagem ainda está sendo preparado pela nossa equipe e estará disponível em breve! ⏳\n\nEscolha outra opção ou digite *0* para voltar.");
                    break;
                }
                default:
                    await sendMsg("Opção inválida. Digite o número correspondente ou *0* para voltar.");
            }
            return;
        }

        // ── Fluxo de Tatuagem/Piercing/Micro: Anamnese ──
        if (currentState === 'TATTOO_ANAMNESE') {
            if (incomingText === '0') { 
                await sendMsg(getWelcomeMessage());
                await setState({ state: 'MENU' });
                return; 
            }
            
            const anamnese = incomingText;
            const normalizedAnamnese = anamnese.toLowerCase();
            const hasAllergy = normalizedAnamnese !== 'não' && normalizedAnamnese !== 'nao' && normalizedAnamnese !== 'n' && normalizedAnamnese.length > 1;

            let msgAgradecimento = `Obrigado pelas informações! ✅`;
            if (hasAllergy) {
                msgAgradecimento = `Entendi. Agradecemos por informar esses detalhes sobre sua saúde. ✅`;
            }

            const servico = rawState.servico;
            const categoryName = (servico?.categoria || servico?.category || '').normalize('NFD').replace(/[\u0300-\u036f]/g, "").toLowerCase();
            const serviceName = (servico?.nome || servico?.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, "").toLowerCase();
            
            // Verifica se é Tatuagem
            const isTattoo = rawState.isTattooFlow || categoryName.includes('tatuag') || serviceName.includes('tatuag') || categoryName.includes('tattoo') || serviceName.includes('tattoo');

            if (isTattoo) {
                // Fluxo Tatuagem: Envia o pedido de detalhes e encerra o bot imediatamente
                const pushName = msg.pushName || 'Cliente WhatsApp';
                const customerPhone = userPhone;

                await sendMsg(
                    `${msgAgradecimento}\n\n` +
                    `🎨 *CRIAÇÃO E ORÇAMENTO DE TATUAGEM*\n\n` +
                    `Para darmos início à sua criação, por favor me descreva o que você deseja tatuar:\n\n` +
                    `1. *Ideia / Desenho* (se tiver referências, envie!)\n` +
                    `2. *Local do corpo* que deseja tatuar\n` +
                    `3. *Tamanho aproximado* em centímetros (cm)\n\n` +
                    `📸 Envie também todas as fotos de referência que você tiver!\n\n` +
                    `━━━━━━━━━━━━━━━━━━━━\n` +
                    `👉 *Por favor, descreva seus detalhes e envie suas imagens na sequência.*\n\n` +
                    `O nosso assistente automático foi pausado agora. A atendente *Dyoli* já foi notificada e dará continuidade ao seu atendimento por aqui! 💬🎨`
                );

                // Salva a anamnese no Supabase usando o fallback para o serviço "Criação de Tatuagem"
                const rawStateWithAnamnese = { 
                    ...rawState, 
                    anamnese, 
                    servico: rawState.servico || { nome: 'Criação de Tatuagem' } 
                };
                saveAnamnesisRecord(rawStateWithAnamnese, pushName, customerPhone, 'Não informado')
                    .catch(err => console.error('Erro ao gerar PDF de anamnese:', err));

                // Coloca imediatamente em atendimento humano (o bot não responde mais)
                await setState({ state: 'WAITING_HUMAN' });
            } else {
                // Fluxo Piercing/Micro: Vai para Escolha de Data
                const nome = servico?.nome || servico?.name || 'Procedimento';
                const valor = servico?.preco || servico?.price || 0;
                const preco = parseFloat(valor).toFixed(2).replace('.', ',');

                await sendMsg(msgAgradecimento);

                await sendMsg(
                    `✨ *${nome.toUpperCase()}*\n` +
                    `💰 Valor: R$ ${preco}\n\n` +
                    `${SEPARATOR}\n\n` +
                    `📅 Para qual *data* você quer agendar?\n\n` +
                    `Digite no formato *DD/MM* (ex: 10/05)\n` +
                    `ou responda *Hoje* ou *Amanhã*.\n\n` +
                    `_Digite *0* para voltar._`
                );
                await setState({ ...rawState, state: 'SELECT_DATE', anamnese: incomingText });
            }
            return;
        }

        // ── Dúvidas e Cuidados (IA) ──
        if (currentState === 'AI_CHATTING') {
            if (incomingText === '0') {
                await setState({ state: 'START' });
                await sendMsg(getWelcomeMessage());
                await setState({ state: 'MENU' });
                return;
            }

            // Simple FAQ keyword matching
            let bestMatch: any = null;
            let highestScore = 0;
            const faqs = config.faq || [];
            
            if (faqs.length > 0) {
                const userWords = incomingText.toLowerCase().split(/\s+/);
                
                faqs.forEach(faq => {
                    const qWords = faq.question.toLowerCase().split(/\s+/);
                    let score = 0;
                    userWords.forEach(uw => {
                        if (uw.length > 3 && faq.question.toLowerCase().includes(uw)) score++;
                    });
                    if (score > highestScore) {
                        highestScore = score;
                        bestMatch = faq;
                    }
                });
            }

            if (bestMatch && highestScore > 0) {
                await sendMsg(`${bestMatch.answer}\n\n${SEPARATOR}\n_Mais alguma dúvida? Digite ou envie *0* para voltar._`);
            } else {
                await sendMsg(`Poxa, não entendi muito bem. Você pode tentar perguntar de outra forma ou enviar *0* para voltar ao menu.`);
            }
            return;
        }

        // ── Aguardando atendimento humano — silêncio ──
        if (currentState === 'WAITING_HUMAN') {
            return;
        }

        } catch (handlerErr: any) {
            console.error(`[💥 ${config.id}] ERRO CRÍTICO no handler de mensagens:`, handlerErr?.message || handlerErr);
            console.error(handlerErr?.stack || '');
        }
    });
}

/**
 * Helper para gerar PDF e salvar registro de anamnese
 */
/**
 * Helper para gerar PDF e enviar registro de anamnese via Edge Function
 */
async function saveAnamnesisRecord(rawState: any, customerName: string, customerPhone: string, cpf: string = 'Não informado') {
    const anamneseText = rawState.anamnese;
    if (!anamneseText) {
        console.warn(`[⚠️ ${config.id}] saveAnamnesisRecord chamado, mas rawState.anamnese está VAZIO.`);
        return null;
    }
    
    try {
        const serviceName = rawState.servico?.nome || rawState.servico?.name || 'Procedimento';
        console.log(`[📄 ${config.id}] Iniciando geração de PDF para ${customerName} (${serviceName})...`);

        // Normalização e Parsing inteligente das opções de saúde
        const t = anamneseText.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, "");
        const check = (keywords: string[]) => keywords.some(kw => {
            const normalizedKw = kw.normalize('NFD').replace(/[\u0300-\u036f]/g, "").toLowerCase();
            return t.includes(normalizedKw);
        });

        const healthOptions = {
            gravidez: check(['grávida', 'gestante', 'amamentando', 'gravida']),
            cardiopatia: check(['coração', 'cardíaco', 'cardiopatia', 'coracao', 'cardiaco']),
            diabetes: check(['diabete', 'açúcar', 'acucar']),
            circulatorio: check(['circulação', 'varizes', 'trombose', 'pressão', 'hipertensão', 'circulacao', 'pressao', 'hipertensao']),
            respiratorio: check(['respiratório', 'pulmão', 'respiratorio', 'pulmao']),
            asma: check(['asma', 'bronquite', 'falta de ar']),
            depressao: check(['depressão', 'ansiedade', 'depressao']),
            cancer: check(['câncer', 'tumor', 'cancer']),
            periodoMenstrual: check(['menstru', 'período', 'periodo', 'ciclo']),
            coagulacao: check(['coagulação', 'sangramento', 'hemof', 'coagulacao']),
            herpes: check(['herpes']),
            infectoContagiosas: check(['hiv', 'hepatite', 'sífilis', 'aids', 'sifilis', 'infecto'])
        };
        
        const pdfBuffer = await generateAnamnesisPDF({
            clientName: customerName,
            phone: customerPhone,
            cpf: cpf,
            service: serviceName,
            anamneseText: anamneseText,
            healthOptions: healthOptions,
            instanceName: config.name || config.id
        });

        const pdfBase64 = pdfBuffer.toString('base64');
        const cleanPhone = customerPhone.replace(/\D/g, '');
        const filename = `anamnese_${config.id}_${cleanPhone}_${Date.now()}.pdf`;

        const body = {
            whatsapp: customerPhone,
            cliente_nome: customerName,
            dados: {
                servico: serviceName,
                respostas: anamneseText,
                cpf: cpf,
                saude: healthOptions,
                instancia: config.id,
                data_preenchimento: new Date().toISOString()
            },
            pdf_base64: pdfBase64,
            pdf_filename: filename,
            observacao: `Bot - ${config.name || config.id}`
        };

        const endpoint = `https://vlepenxinekoljxecomr.supabase.co/functions/v1/bot-anamnese`;
        
        const response = await axios.post(endpoint, body, {
            headers: {
                'Content-Type': 'application/json',
                'x-bot-secret': config.botApiSecret || 'pcon-secret-key'
            }
        });

        console.log(`[✅ ${config.id}] Anamnese enviada com sucesso! Status: ${response.status}`);
        return true;
    } catch (err: any) {
        const errorDetail = err.response?.data || err.message;
        const statusCode = err.response?.status;
        console.error(`[❌ ${config.id}] Erro ao enviar anamnese (Status ${statusCode}):`, JSON.stringify(errorDetail));
        return null;
    }
}

app.all('/api/status', async (req: any, res: any) => {
    const isConnected = !!globalSock?.user;
    let qrBase64 = '';
    let pairingCode = '';
    
    const phoneParam = req.query.phone || req.query.phoneNumber || req.query.number || req.body?.phone || req.body?.phoneNumber || req.body?.number;

    if (phoneParam && !isConnected && globalSock) {
        try {
            let phone = String(phoneParam).replace(/\D/g, '');
            if (phone.length === 10 || phone.length === 11) {
                phone = '55' + phone;
            }
            console.log(`[📱 ${config.id}] Solicitando código de pareamento para o número: ${phone}`);
            
            if (globalSock.authState?.creds?.registered) {
                console.log(`[⚠️ ${config.id}] Socket já registrado no Baileys. Ignorando solicitação de código.`);
            } else {
                pairingCode = await globalSock.requestPairingCode(phone);
                console.log(`[🔑 ${config.id}] Código de pareamento gerado com sucesso: ${pairingCode}`);
            }
        } catch (err: any) {
            console.error(`[❌ ${config.id}] Erro ao gerar código de pareamento:`, err?.message || err);
        }
    }

    if (latestQR && !isConnected && !pairingCode) {
        try { 
            qrBase64 = await QRCode.toDataURL(latestQR, { 
                scale: 12, 
                margin: 2,
                color: {
                    dark: '#000000',
                    light: '#ffffff'
                }
            }); 
        } catch (err) {}
    }

    res.json({ 
        status: isConnected ? 'CONNECTED' : (pairingCode ? 'CONNECTING' : (latestQR ? 'QR_READY' : 'CONNECTING')), 
        qr: latestQR,
        code: pairingCode || latestQR,
        pairingCode: pairingCode,
        pairing_code: pairingCode,
        qrcode: qrBase64,
        qrCode: qrBase64,
        qr_code: qrBase64,
        image: qrBase64,
        pairingCodeEnabled: true
    });
});

app.all('/api/pairing-code', async (req: any, res: any) => {
    const isConnected = !!globalSock?.user;
    let pairingCode = '';
    const phoneParam = req.query.phone || req.query.phoneNumber || req.query.number || req.body?.phone || req.body?.phoneNumber || req.body?.number;

    if (phoneParam && !isConnected && globalSock) {
        try {
            let phone = String(phoneParam).replace(/\D/g, '');
            if (phone.length === 10 || phone.length === 11) {
                phone = '55' + phone;
            }
            console.log(`[📱 ${config.id}] Solicitando código de pareamento via endpoint dedicado para: ${phone}`);
            if (globalSock.authState?.creds?.registered) {
                console.log(`[⚠️ ${config.id}] Socket já registrado no Baileys.`);
            } else {
                pairingCode = await globalSock.requestPairingCode(phone);
                console.log(`[🔑 ${config.id}] Código de pareamento gerado via endpoint dedicado: ${pairingCode}`);
            }
        } catch (err: any) {
            console.error(`[❌ ${config.id}] Erro no endpoint dedicado ao gerar código de pareamento:`, err?.message || err);
        }
    }

    res.json({
        success: !!pairingCode,
        sucesso: !!pairingCode,
        status: isConnected ? 'CONNECTED' : (pairingCode ? 'CONNECTING' : 'DISCONNECTED'),
        code: pairingCode,
        pairingCode: pairingCode,
        pairing_code: pairingCode,
        pairingCodeEnabled: true
    });
});

app.all('/api/pair', async (req: any, res: any) => {
    const isConnected = !!globalSock?.user;
    let pairingCode = '';
    const phoneParam = req.query.phone || req.query.phoneNumber || req.query.number || req.body?.phone || req.body?.phoneNumber || req.body?.number;

    if (phoneParam && !isConnected && globalSock) {
        try {
            let phone = String(phoneParam).replace(/\D/g, '');
            if (phone.length === 10 || phone.length === 11) {
                phone = '55' + phone;
            }
            console.log(`[📱 ${config.id}] Solicitando código de pareamento via endpoint alternativo para: ${phone}`);
            if (globalSock.authState?.creds?.registered) {
                console.log(`[⚠️ ${config.id}] Socket já registrado no Baileys.`);
            } else {
                pairingCode = await globalSock.requestPairingCode(phone);
                console.log(`[🔑 ${config.id}] Código de pareamento gerado via endpoint alternativo: ${pairingCode}`);
            }
        } catch (err: any) {
            console.error(`[❌ ${config.id}] Erro no endpoint alternativo ao gerar código de pareamento:`, err?.message || err);
        }
    }

    res.json({
        success: !!pairingCode,
        sucesso: !!pairingCode,
        status: isConnected ? 'CONNECTED' : (pairingCode ? 'CONNECTING' : 'DISCONNECTED'),
        code: pairingCode,
        pairingCode: pairingCode,
        pairing_code: pairingCode,
        pairingCodeEnabled: true
    });
});

app.post('/api/logout', async (req, res) => {
    try {
        console.log(`[🔌 ${config.id}] Recebido pedido de logout remoto...`);
        
        // Se já estiver deslogado, nem tenta o logout do Baileys para evitar erro
        if (globalSock) {
            try {
                // Se não houver usuário, provavelmente já está deslogado
                if (globalSock.user) {
                    await globalSock.logout();
                } else {
                    console.log(`[🔌 ${config.id}] Socket existe mas sem usuário. Ignorando logout do Baileys.`);
                }
            } catch (logoutErr: any) {
                console.warn(`[⚠️ ${config.id}] Erro ao tentar logout do Baileys (provavelmente já desconectado):`, logoutErr.message);
            }
        }
        
        // Remove a pasta da sessão para garantir limpeza total
        const sessionPath = path.resolve(config.sessionFolder || `sessions/${config.id}`);
        try {
            if (fs.existsSync(sessionPath)) {
                console.log(`[🧹 ${config.id}] Removendo pasta da sessão: ${sessionPath}`);
                fs.rmSync(sessionPath, { recursive: true, force: true });
            }
        } catch (rmErr: any) {
            console.error(`[❌ ${config.id}] Erro ao remover pasta da sessão:`, rmErr.message);
            // No Windows, às vezes o arquivo está preso. Vamos tentar renomear se falhar? 
            // Por enquanto só logamos, pois o process.exit(0) deve liberar os handles.
        }

        res.json({ success: true, message: 'Desconectado com sucesso. Reiniciando...' });
        
        // Pequeno delay para responder e depois reiniciar
        setTimeout(() => {
            console.log(`[🔄 ${config.id}] Reiniciando processo...`);
            process.exit(0); // O PM2 ou script de loop vai reiniciar
        }, 1500);

    } catch (err: any) {
        console.error(`[💥 ${config.id}] Erro no endpoint de logout:`, err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.listen(config.port, () => { console.log(`[🌐 ${config.id}] Porta ${config.port}`); });

// Fila de mensagens via Supabase (para integração sem necessidade de porta exposta)
setInterval(async () => {
    if (!globalSock?.user) return;
    try {
        const { data: msgs } = await supabase.from('whatsapp_queue')
            .select('*').eq('instance_id', config.id).eq('status', 'pending')
            .order('created_at', { ascending: true }).limit(5);
        for (const msg of msgs || []) {
            try {
                const jid = await resolveJid(globalSock, msg.numero, { strict: true });
                if ((globalSock as any).sendWithTyping) {
                    await (globalSock as any).sendWithTyping(jid, { text: msg.mensagem });
                } else {
                    await globalSock.sendMessage(jid, { text: msg.mensagem });
                }
                await supabase.from('whatsapp_queue').update({ status: 'sent', processed_at: new Date().toISOString() }).eq('id', msg.id);
                console.log('[SENT ' + config.id + '] Fila enviada para ' + msg.numero);
            } catch (e: any) {
                await supabase.from('whatsapp_queue').update({ status: 'error' }).eq('id', msg.id);
                console.error(`[ERR ${config.id}] Erro fila:`, e?.message);
            }
        }
    } catch (_e) {}
}, 5000);
connectToWhatsApp();
