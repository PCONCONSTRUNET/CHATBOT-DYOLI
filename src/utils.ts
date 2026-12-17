
export const SEPARATOR = '━━━━━━━━━━━━━━━━━━━━';


export const formatMsg = (template: string, vars: any = {}) => {
    let res = template;
    Object.keys(vars).forEach(key => {
        // Suporta {key} e {KEY}
        res = res.replace(new RegExp(`{${key}}`, 'g'), vars[key]);
        res = res.replace(new RegExp(`{${key.toUpperCase()}}`, 'g'), vars[key]);
    });
    return res;
};

/**
 * Normaliza um número de telefone para um JID válido do WhatsApp.
 * Remove o 9º dígito para números brasileiros com DDD >= 31, se presente.
 */
export function formatJid(phone: string): string {
    if (!phone) return '';
    let clean = phone.replace(/\D/g, '');
    
    // Adiciona o DDI brasileiro (55) se tiver apenas DDD + número (10 ou 11 dígitos)
    if (clean.length === 10 || clean.length === 11) {
        clean = '55' + clean;
    }
    
    // Se for um número brasileiro com 13 dígitos (55 + DDD + 9 dígitos)
    if (clean.startsWith('55') && clean.length === 13) {
        const ddd = parseInt(clean.substring(2, 4), 10);
        // Para DDDs >= 31, os JIDs do WhatsApp omitem o 9º dígito
        if (ddd >= 31) {
            clean = '55' + ddd + clean.substring(5);
        }
    }
    
    return clean.includes('@') ? clean : `${clean}@s.whatsapp.net`;
}

/** Erro lançado quando nenhuma variação do número existe no WhatsApp. */
export class WhatsAppNumberNotFoundError extends Error {
    constructor(public phone: string, public tried: string[]) {
        super(`Número ${phone} não encontrado no WhatsApp (testado: ${tried.join(', ')})`);
        this.name = 'WhatsAppNumberNotFoundError';
    }
}

/**
 * Gera as variações de número a testar no WhatsApp, na ordem de preferência.
 *
 * Celulares brasileiros podem estar registrados com ou sem o 9º dígito,
 * dependendo de quando a conta foi criada — e isso não dá para saber pelo DDD.
 * Ex.: +55 48 93381-8601 está registrado COM o 9; contas antigas de DDD >= 31
 * costumam estar SEM. Por isso testamos as duas formas.
 */
export function jidCandidates(phone: string): string[] {
    if (!phone) return [];
    // Já é um JID especial (grupo, lid etc.) — não mexe
    if (phone.includes('@') && !phone.endsWith('@s.whatsapp.net')) return [phone];

    let clean = phone.replace(/@s\.whatsapp\.net$/, '').replace(/\D/g, '');
    if (!clean) return [];

    // DDD + número sem DDI (10 ou 11 dígitos) => Brasil
    if (clean.length === 10 || clean.length === 11) clean = '55' + clean;

    const candidates = [clean];

    if (clean.startsWith('55')) {
        const ddd = clean.substring(2, 4);
        const local = clean.substring(4);
        if (local.length === 9 && local.startsWith('9')) {
            // Celular com 9 -> também testa sem o 9
            candidates.push(`55${ddd}${local.substring(1)}`);
        } else if (local.length === 8 && /^[6-9]/.test(local)) {
            // Celular antigo de 8 dígitos -> também testa com o 9
            candidates.push(`55${ddd}9${local}`);
        }
        // Fixo (8 dígitos começando em 2-5) fica só como está
    }

    return candidates.map(c => `${c}@s.whatsapp.net`);
}

/**
 * Resolve o JID correto consultando o WhatsApp (onWhatsApp) para cada variação
 * do número (com e sem o 9º dígito) e retornando a primeira que existir.
 *
 * - strict = true: se o WhatsApp responder que NENHUMA variação existe, lança
 *   WhatsAppNumberNotFoundError em vez de enviar para um número inexistente
 *   (o Baileys não dá erro nesse caso e a mensagem simplesmente some).
 * - Se a consulta falhar (rede/bot desconectado), cai no formatJid antigo.
 */
export async function resolveJid(sock: any, phone: string, opts: { strict?: boolean } = {}): Promise<string> {
    const fallback = formatJid(phone);
    if (!sock) return fallback;

    const candidates = jidCandidates(phone);
    if (candidates.length === 1 && !candidates[0].endsWith('@s.whatsapp.net')) return candidates[0];

    let checked = 0;
    for (const candidate of candidates) {
        try {
            const resolved = await sock.onWhatsApp(candidate);
            checked++;
            const hit = resolved?.find((r: any) => r?.exists);
            if (hit?.jid) {
                if (candidate !== candidates[0]) {
                    console.log(`[JID Resolver] ${phone} encontrado na variação ${hit.jid}`);
                }
                return hit.jid;
            }
        } catch (err: any) {
            console.warn(`[JID Resolver] Falha ao consultar ${candidate} via onWhatsApp:`, err.message || err);
        }
    }

    // Todas as variações foram consultadas e nenhuma existe no WhatsApp
    if (checked === candidates.length && checked > 0) {
        console.warn(`[JID Resolver] ${phone} não existe no WhatsApp (testado: ${candidates.join(', ')})`);
        if (opts.strict) throw new WhatsAppNumberNotFoundError(phone, candidates);
    }

    return fallback;
}

