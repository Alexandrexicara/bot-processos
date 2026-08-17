const TelegramBot = require('node-telegram-bot-api');
const crypto = require('crypto');
const pool = require('./db');
const { consultarProcesso } = require('./apiRouter');
const { parseMensagem } = require('./parser');
const { gerarPDFProcesso } = require('./services/pdfService');

const bots = {};
const BASE_URL = process.env.BASE_URL || '';

async function iniciarBot(token, userId) {

    if (!token || !token.trim()) {
        console.log(`[BotManager] ⚠️ Token vazio para userId=${userId}, ignorando`);
        return;
    }
    if (bots[token]) {
        console.log(`[BotManager] ⚠️ Bot já ativo para token ...${token.slice(-8)}`);
        return;
    }

    // Valida o token antes de iniciar
    try {
        const testBot = new TelegramBot(token);
        const me = await testBot.getMe();
        console.log(`[BotManager] ✅ Token válido: @${me.username} (userId=${userId})`);
    } catch (err) {
        console.error(`[BotManager] ❌ Token inválido para userId=${userId}: ${err.message}`);
        try {
            await pool.query("UPDATE usuarios SET bot_token = NULL WHERE id = $1", [userId]);
        } catch (e) {}
        return;
    }

    const options = {};
    if (!BASE_URL) {
        options.polling = true;
    }

    const bot = new TelegramBot(token, options);

    bot.on('polling_error', (err) => {
        if (err.code === 'ETELEGRAM' && err.message?.includes('404')) {
            console.error(`[BotManager] ❌ Token inválido (404). Parando bot userId=${userId}`);
            bot.stopPolling();
            delete bots[token];
        } else {
            console.error(`[BotManager] ⚠️ Polling error userId=${userId}:`, err.message);
        }
    });

    if (BASE_URL) {
        try {
            const webhookUrl = `${BASE_URL}/webhook/${userId}`;
            await bot.setWebHook(webhookUrl);
            console.log(`[BotManager] 🌐 Webhook registrado: ${webhookUrl}`);
        } catch (err) {
            console.error(`[BotManager] ❌ Falha ao registar webhook userId=${userId}:`, err.message);
        }
    } else {
        console.log(`[BotManager] 📡 Polling local ativo`);
    }

    // Comando /start
    bot.onText(/^\/start$/, (msg) => {
        bot.sendMessage(msg.chat.id,
            `🤖 *Bot de Processos ativo!*\n\n` +
            `Envie:\n` +
            `📄 *Número do processo* — ex: \`0000000-00.0000.0.00.0000\`\n` +
            `👤 *OAB* — ex: \`/oab MS 3616\` ou \`MS3616\`\n` +
            `🪪 *CPF/CNPJ* — envia o número direto (11 ou 14 dígitos)\n` +
            `📝 *Nome da parte* — ex: \`José da Silva\`\n\n` +
            `Comandos:\n` +
            `/oab UF NUMERO — buscar por OAB\n` +
            `/p NUMERO — buscar por processo\n` +
            `/help — esta mensagem`,
            { parse_mode: 'Markdown' }
        );
    });

    // Comando /help e /ajuda
    bot.onText(/^\/(help|ajuda)$/, (msg) => {
        bot.sendMessage(msg.chat.id,
            `🤖 *Bot de Processos*\n\n` +
            `🔍 *Buscar processos:*\n` +
            `Envie o número do processo no formato CNJ\n` +
            `Ex: \`0000000-00.0000.0.00.0000\`\n\n` +
            `👤 *Buscar por OAB:*\n` +
            `Envie \`/oab UF NUMERO\`\n` +
            `Ex: \`/oab MS 3616\`\n` +
            `Ou simplesmente: \`MS 3616\` / \`MS3616\`\n\n` +
            `🪪 *Buscar por CPF/CNPJ:*\n` +
            `Envie o número (11 dígitos CPF, 14 dígitos CNPJ)\n\n` +
            `📝 *Buscar por nome:*\n` +
            `Envie o nome da parte ou advogado\n\n` +
            `⚠️ *Importante:*\n` +
            `- OAB: sempre UF + número (ex: MS 3616)\n` +
            `- Processo: formato CNJ com 20 dígitos`,
            { parse_mode: 'Markdown' }
        );
    });

    // Comando /oab
    bot.onText(/^\/oab\s+(.+)/, async (msg, match) => {
        const chatId = msg.chat.id;
        const parsed = parseMensagem(msg.text);

        if (parsed.tipo !== 'oab' || !parsed.uf || !parsed.numero) {
            bot.sendMessage(chatId, '❌ Formato inválido. Use: `/oab UF NUMERO`\nEx: `/oab MS 3616`', { parse_mode: 'Markdown' });
            return;
        }

        await processarConsultaArquivo(bot, chatId, parsed, userId, `OAB ${parsed.uf}${parsed.numero}`);
    });

    // Comando /detalhes - busca detalhes de um processo por número
    bot.onText(/^\/detalhes\s+(.+)/, async (msg, match) => {
        const chatId = msg.chat.id;
        const numero = match[1].trim();
        
        bot.sendMessage(chatId, `🔍 Buscando detalhes de ${numero}...`);
        const query = { tipo: 'processo', numero: numero, original: numero };
        await processarConsultaIndividual(bot, chatId, query, userId);
    });

    // Mensagens normais (processos, OAB sem comando, nomes)
    bot.on('message', async (msg) => {
        if (msg.text?.startsWith('/')) return;

        const parsed = parseMensagem(msg.text);

        if (parsed.tipo === 'desconhecido') {
            bot.sendMessage(msg.chat.id,
                '🤔 Não entendi. Envie um número de processo, OAB ou nome.\n' +
                'Digite /help para ver como usar.'
            );
            return;
        }

        let label = '';
        if (parsed.tipo === 'oab') label = `OAB ${parsed.uf}${parsed.numero}`;
        else if (parsed.tipo === 'processo') label = `processo ${parsed.numero}`;
        else if (parsed.tipo === 'cpf') label = `CPF ${parsed.numero}`;
        else if (parsed.tipo === 'cnpj') label = `CNPJ ${parsed.numero}`;
        else label = `"${parsed.texto}"`;

        // Para OAB, CPF, CNPJ e nome → gera arquivo .txt com todos os resultados
        // Para processo individual → mostra detalhes na mensagem
        if (parsed.tipo === 'processo') {
            await processarConsultaIndividual(bot, msg.chat.id, parsed, userId);
        } else {
            await processarConsultaArquivo(bot, msg.chat.id, parsed, userId, label);
        }
    });

    // ── Callback queries dos botões inline ──────────────
    bot.on('callback_query', async (query) => {
        const chatId = query.message.chat.id;
        const data = query.data;
        
        try {
            if (data.startsWith('pdf:')) {
                const numero = data.substring(4);
                bot.answerCallbackQuery(query.id, { text: '⚡ Gerando PDF...' });
                
                const proc = await pool.query(
                    'SELECT * FROM processos WHERE numero=$1 AND usuario_id=$2 LIMIT 1',
                    [numero, userId]
                );
                
                let dadosPDF;
                if (proc.rows.length > 0) {
                    const userRes = await pool.query('SELECT * FROM usuarios WHERE id=$1', [userId]);
                    const resultados = await consultarProcesso(numero, userRes.rows[0]);
                    const lista = Array.isArray(resultados) ? resultados : [resultados];
                    dadosPDF = lista.find(r => r.numero === numero) || lista[0] || { numero, ultimo_status: proc.rows[0].ultimo_status };
                } else {
                    dadosPDF = { numero };
                }

                const pdfBuffer = await gerarPDFProcesso(dadosPDF);
                const fileName = `processo_${numero.replace(/[^0-9]/g, '')}.pdf`;
                
                await bot.sendDocument(chatId, pdfBuffer, {}, {
                    filename: fileName,
                    contentType: 'application/pdf'
                });
                
            } else if (data.startsWith('share:')) {
                const numero = data.substring(6);
                bot.answerCallbackQuery(query.id, { text: '📋 Mensagem pronta!' });
                
                const userRes = await pool.query('SELECT * FROM usuarios WHERE id=$1', [userId]);
                const resultados = await consultarProcesso(numero, userRes.rows[0]);
                const lista = Array.isArray(resultados) ? resultados : [resultados];
                const detalhe = lista.find(r => r.numero === numero) || lista[0] || {};
                
                const msg = formatarResultado({ ...detalhe, numero });
                bot.sendMessage(chatId, '📤 *Compartilhe esta mensagem:*\n\n' + msg, { parse_mode: 'Markdown' });
            }
        } catch (err) {
            console.error('[BotManager] Erro callback:', err.message);
            bot.answerCallbackQuery(query.id, { text: '❌ Erro ao processar' });
        }
    });

    bots[token] = bot;
    bot.userId = userId;
    console.log(`[BotManager] 🤖 Bot iniciado para userId=${userId}`);
}

// ═══════════════════════════════════════════════════════════
// MODO ARQUIVO: Busca múltiplos resultados e entrega detalhes.txt
// com link clicável direto para o tribunal de cada processo
// ═══════════════════════════════════════════════════════════
async function processarConsultaArquivo(bot, chatId, query, userId, label) {
    const msgBuscando = await bot.sendMessage(chatId, `🔍 Buscando processos...`);

    bot.sendChatAction(chatId, 'typing');
    const typingInterval = setInterval(() => {
        bot.sendChatAction(chatId, 'typing');
    }, 4000);

    try {
        const userRes = await pool.query("SELECT * FROM usuarios WHERE id=$1", [userId]);
        const user = userRes.rows[0];

        const resultados = await consultarProcesso(query, user);

        clearInterval(typingInterval);

        if (!resultados || resultados.length === 0) {
            await bot.editMessageText('❌ Nenhum processo encontrado.', {
                chat_id: chatId, message_id: msgBuscando.message_id
            });
            return;
        }

        const lista = Array.isArray(resultados) ? resultados : [resultados];

        await bot.editMessageText(
            `✅ Encontrados ${lista.length} processos — gerando detalhes...`,
            { chat_id: chatId, message_id: msgBuscando.message_id }
        );

        // Salvar processos no banco
        for (const dados of lista) {
            try {
                await pool.query(
                    `INSERT INTO processos (numero, usuario_id, ultimo_status) VALUES ($1,$2,$3)`,
                    [dados.numero, userId, dados.data]
                );
            } catch (dbErr) {
                if (dbErr.code !== '23505') {
                    console.error('[BotManager] Erro ao salvar processo:', dbErr.message);
                }
            }
        }

        // Gerar e enviar SOMENTE o arquivo detalhes.html com links de tribunal
        const htmlContent = gerarDetalhesHtml(lista, query, label);
        const htmlBuffer = Buffer.from(htmlContent, 'utf-8');

        let fileName = '';
        if (query.tipo === 'oab') {
            fileName = `OAB_${query.uf}${query.numero}_detalhes.html`;
        } else if (query.tipo === 'cpf' || query.tipo === 'cnpj') {
            fileName = `${query.numero}_detalhes.html`;
        } else {
            fileName = `${label.replace(/\s+/g, '_')}_detalhes.html`;
        }

        const telefones = coletarTelefones(lista);
        const temTelefones = telefones.length > 0;

        const caption =
            `✅ <b>${lista.length} processo(s) encontrado(s)</b>\n\n` +
            `${query.tipo === 'oab' ? `OAB: ${query.uf}${query.numero}` : `Busca: ${label}`}\n` +
            `${temTelefones ? '\n📞 Telefones incluídos' : ''}\n\n` +
            `Abra o arquivo no navegador — cada processo tem link clicável do tribunal.`;

        await bot.sendDocument(chatId, htmlBuffer, {
            caption: caption,
            parse_mode: 'HTML'
        }, {
            filename: fileName,
            contentType: 'text/html'
        });

    } catch (err) {
        clearInterval(typingInterval);
        console.error('[BotManager] Erro na consulta:', err);
        try {
            await bot.editMessageText('⚠️ Erro ao consultar. Tente novamente mais tarde.', {
                chat_id: chatId, message_id: msgBuscando.message_id
            });
        } catch (e) {
            bot.sendMessage(chatId, '⚠️ Erro ao consultar. Tente novamente mais tarde.');
        }
    }
}

// ═══════════════════════════════════════════════════════════
// MODO INDIVIDUAL: Busca um processo e mostra detalhes + botões
// ═══════════════════════════════════════════════════════════
async function processarConsultaIndividual(bot, chatId, query, userId) {
    bot.sendChatAction(chatId, 'typing');
    const typingInterval = setInterval(() => {
        bot.sendChatAction(chatId, 'typing');
    }, 4000);

    try {
        const userRes = await pool.query("SELECT * FROM usuarios WHERE id=$1", [userId]);
        const user = userRes.rows[0];

        const resultados = await consultarProcesso(query, user);

        clearInterval(typingInterval);

        if (!resultados || resultados.length === 0) {
            bot.sendMessage(chatId,
                '❌ *Nenhum resultado encontrado.*\n\n' +
                'Verifique se o número do processo está correto.\n' +
                'Formato: `NNNNNNN-DD.AAAA.J.TR.OOOO` (20 dígitos)',
                { parse_mode: 'Markdown' }
            );
            return;
        }

        const lista = Array.isArray(resultados) ? resultados : [resultados];

        for (const dados of lista.slice(0, 5)) {
            try {
                await pool.query(
                    `INSERT INTO processos (numero, usuario_id, ultimo_status) VALUES ($1,$2,$3)`,
                    [dados.numero, userId, dados.data]
                );
            } catch (dbErr) {
                if (dbErr.code !== '23505') {
                    console.error('[BotManager] Erro ao salvar processo:', dbErr.message);
                }
            }

            const mensagem = formatarResultado(dados);
            
            const botoes = {
                inline_keyboard: [
                    [
                        { text: '📥 PDF', callback_data: `pdf:${dados.numero}` },
                        { text: '📤 Compartilhar', callback_data: `share:${dados.numero}` }
                    ]
                ]
            };
            
            bot.sendMessage(chatId, mensagem, { parse_mode: 'Markdown', reply_markup: botoes });

            if (lista.length > 3) {
                await new Promise(r => setTimeout(r, 300));
            }
        }

    } catch (err) {
        clearInterval(typingInterval);
        console.error('[BotManager] Erro na consulta:', err);
        bot.sendMessage(chatId, '⚠️ Erro ao consultar. Tente novamente mais tarde.');
    }
}

// ═══════════════════════════════════════════════════════════
// Formatar um processo individual para mensagem no Telegram
// Modelo idêntico ao SupremoDo7
// ═══════════════════════════════════════════════════════════
function formatarProcessoMsg(p, linkPublico) {
    const linhas = [];
    const num = p.numero || 'N/A';
    const linkProc = `${linkPublico}/processo/${encodeURIComponent(num)}`;

    linhas.push(`PROCESSO: ${num}`);
    linhas.push(`LINK: ${linkProc}`);
    linhas.push(`TRIBUNAL: ${p.tribunal || p.tribunal_descricao || 'N/A'}`);
    if (p.classe) linhas.push(`CLASSE: ${p.classe}`);
    if (p.assunto) linhas.push(`ASSUNTO: ${p.assunto}`);
    if (p.valor_causa) linhas.push(`VALOR: ${p.valor_causa}`);
    if (p.data) linhas.push(`DATA INICIO: ${p.data}`);
    if (p.data_ultima_movimentacao) linhas.push(`DATA ULTIMO MOVIMENTO: ${p.data_ultima_movimentacao}`);
    if (p.orgaoJulgador) linhas.push(`ORGAO JULGADOR: ${p.orgaoJulgador}`);

    // Última movimentação
    if (p.movimentacoes && p.movimentacoes.length > 0) {
        const ultima = p.movimentacoes[0];
        linhas.push(`ULTIMA MOVIMENTACAO:`);
        linhas.push(`  DATA: ${ultima.data || ''}`);
        linhas.push(`  DESCRICAO: ${ultima.descricao || ultima.texto || ''}`);
    }

    linhas.push('');

    // Polo Ativo
    const poloAtivo = (p.partes || []).filter(pt => {
        const tipo = (pt.tipo || pt.polo || '').toLowerCase();
        return tipo.includes('ativo') || tipo.includes('autor') || tipo.includes('requerente') || tipo.includes('impugnante');
    });

    if (poloAtivo.length > 0 || p.polo_ativo) {
        linhas.push('POLO ATIVO:');
        if (poloAtivo.length > 0) {
            for (const parte of poloAtivo) {
                linhas.push(`- NOME: ${parte.nome || 'N/A'}`);
                if (parte.cpf) linhas.push(`- DOC: ${parte.cpf}`);
                if (parte.cnpj) linhas.push(`- DOC: ${parte.cnpj}`);
                // Telefones
                const tels = [];
                if (parte.telefone) tels.push(parte.telefone);
                if (parte.telefones) tels.push(...parte.telefones);
                if (tels.length > 0) {
                    linhas.push('- TELEFONES:');
                    tels.forEach((t, idx) => linhas.push(`  ${idx + 1}. 📞 ${t}`));
                }
                // Advogados
                if (parte.advogados && parte.advogados.length > 0) {
                    for (const adv of parte.advogados) {
                        const nomeAdv = typeof adv === 'string' ? adv : (adv.nome || '');
                        const cpfAdv = typeof adv === 'object' ? (adv.cpf || '') : '';
                        linhas.push(`- ADVOGADO: ${nomeAdv}${cpfAdv ? ' (CPF: ' + cpfAdv + ')' : ''}`);
                    }
                }
            }
        } else if (p.polo_ativo) {
            linhas.push(`- NOME: ${p.polo_ativo}`);
        }
    }

    linhas.push('');

    // Polo Passivo
    const poloPassivo = (p.partes || []).filter(pt => {
        const tipo = (pt.tipo || pt.polo || '').toLowerCase();
        return tipo.includes('passivo') || tipo.includes('reu') || tipo.includes('r\u00e9u') || tipo.includes('requerido') || tipo.includes('impugnado');
    });

    if (poloPassivo.length > 0 || p.polo_passivo) {
        linhas.push('POLO PASSIVO:');
        if (poloPassivo.length > 0) {
            for (const parte of poloPassivo) {
                linhas.push(`- NOME: ${parte.nome || 'N/A'}`);
                if (parte.cpf) linhas.push(`- DOC: ${parte.cpf}`);
                if (parte.cnpj) linhas.push(`- DOC: ${parte.cnpj}`);
                if (parte.telefone) linhas.push(`- TELEFONE: ${parte.telefone}`);
            }
        } else if (p.polo_passivo) {
            linhas.push(`- NOME: ${p.polo_passivo}`);
        }
    }

    return linhas.join('\n');
}

// ═══════════════════════════════════════════════════════════
// Mapeamento tribunal DataJud → função que gera URL de consulta pública pelo número CNJ
// ═══════════════════════════════════════════════════════════
// Cada entrada é uma função (cnj, raw) => url
// cnj = número formatado "NNNNNNN-DD.AAAA.J.TT.OOOO"
// raw = 20 dígitos sem formatação
const TRIBUNAL_URL_FN = {
    // ── SAJ (TJSP, TJBA, TJCE, TJMS, TJMT, TJAL, TJTO, TJAC, TJRN, TJAM, TJMA) ──
    // Busca por número unificado: search.do com cbPesquisa=NUMPROC
    'TJSP': (cnj) => `https://esaj.tjsp.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,
    'TJBA': (cnj) => `https://esaj.tjba.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,
    'TJCE': (cnj) => `https://esaj.tjce.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,
    'TJMS': (cnj) => `https://esaj.tjms.jus.br/cpopg5/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,
    'TJMT': (cnj) => `https://consultasaj.tjmt.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,
    'TJAL': (cnj) => `https://esaj.tjal.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,
    'TJTO': (cnj) => `https://esaj.tjto.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,
    'TJAC': (cnj) => `https://esaj.tjac.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,
    'TJRN': (cnj) => `https://esaj.tjrn.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,
    'TJAM': (cnj) => `https://consultasaj.tjam.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,
    'TJMA': (cnj) => `https://consultasaj.tjma.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,
    'TJSC': (cnj) => `https://esaj.tjsc.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`,

    // ── RJ: usa número CNJ direto na URL ──
    'TJRJ': (cnj) => `https://www3.tjrj.jus.br/consultaprocessual/processo?numProcesso=${encodeURIComponent(cnj)}`,

    // ── MG: busca por número unificado ──
    'TJMG': (cnj) => `https://www4.tjmg.jus.br/juridico/sf/proc_resultado2.jsp?listaProcessos=${encodeURIComponent(cnj)}`,

    // ── RS: busca simples ──
    'TJRS': (cnj) => `https://www.tjrs.jus.br/site_php/consulta/consulta_processo.php?q=${encodeURIComponent(cnj)}`,

    // ── PR: Projudi ──
    'TJPR': (cnj) => `https://projudi.tjpr.jus.br/projudi/processo/detalheProcesso.do?numero=${encodeURIComponent(cnj)}`,

    // ── TJDFT ──
    'TJDFT': (cnj) => `https://cache.tjdft.jus.br/consultaProcessual/consultaProcessual?pId=${encodeURIComponent(cnj)}`,

    // ── ES ──
    'TJES': (cnj) => `https://sistemas.tjes.jus.br/bnmp/consulta-processo?numero=${encodeURIComponent(cnj)}`,

    // ── GO: Projudi ──
    'TJGO': (cnj) => `https://projudi.tjgo.jus.br/BuscaProcesso?PaginaAtual=1&NumeroProcesso=${encodeURIComponent(cnj)}`,

    // ── PE ──
    'TJPE': (cnj) => `https://srv01.tjpe.jus.br/consultaprocessoeletronico/processo/${encodeURIComponent(cnj)}`,

    // ── PA ──
    'TJPA': (cnj) => `https://libra.tjpa.jus.br/LIBRA/usuario/processo/cpopg/show?processo=${encodeURIComponent(cnj)}`,

    // ── PI ──
    'TJPI': (cnj) => `https://www.tjpi.jus.br/themis-portal/processo/${encodeURIComponent(cnj)}`,

    // ── PB: Projudi ──
    'TJPB': (cnj) => `https://projudi.tjpb.jus.br/projudi/processo/detalheProcesso.do?numero=${encodeURIComponent(cnj)}`,

    // ── SE ──
    'TJSE': (cnj) => `https://www.tjse.jus.br/portal/consultas/processo?tipo=ELETRONICO&numero=${encodeURIComponent(cnj)}`,

    // ── RO ──
    'TJRO': (cnj) => `https://www.tjro.jus.br/consultasprocesso/process/${encodeURIComponent(cnj)}`,

    // ── AP / RR: TucuJuris ──
    'TJAP': (cnj) => `https://tucujuris.tjap.jus.br/tucujuris/pages/consulta-processo/consulta-processo.html?processo=${encodeURIComponent(cnj)}`,
    'TJRR': (cnj) => `https://tucujuris.tjrr.jus.br/tucujuris/pages/consulta-processo/consulta-processo.html?processo=${encodeURIComponent(cnj)}`,

    // ── Federais ──
    'TRF1': (_cnj, raw) => `https://processual.trf1.jus.br/consultaProcessual/processo.php?proc=${raw}`,
    'TRF2': (_cnj, raw) => `https://portal.trf2.jus.br/portal/processo/consulta-processual?proc=${raw}`,
    'TRF3': (_cnj, raw) => `https://www.trf3.jus.br/trf3r/v1/processo/${raw}`,
    'TRF4': (_cnj, raw) => `https://eproc.trf4.jus.br/eproc/controlador.php?acao=processo_consulta_publica&num_processo=${raw}`,
    'TRF5': (_cnj, raw) => `https://eproc.trf5.jus.br/eproc/controlador.php?acao=processo_consulta_publica&num_processo=${raw}`,

    // ── Superiores ──
    'STJ':  (_cnj, raw) => `https://processo.stj.jus.br/processo/pesquisa/?tipoPesquisa=tipoPesquisaNumeroRegistro&termo=${raw}`,
    'TST':  (cnj) => `https://consultaprocessual.tst.jus.br/consultaProcessual/consultaTstNumUnica.do?consulta=Consultar&numeroTst=${encodeURIComponent(cnj)}`,
    'STF':  (cnj) => `https://portal.stf.jus.br/processos/pesquisar?numero=${encodeURIComponent(cnj)}`,
};

// Normaliza o nome do tribunal para obter a chave do mapeamento
function normalizarTribunal(tribunal) {
    if (!tribunal) return null;
    const t = tribunal.toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    for (const sigla of Object.keys(TRIBUNAL_URL_FN)) {
        if (t.startsWith(sigla) || t.includes(sigla)) return sigla;
    }
    return null;
}

// Formata número bruto (20 dígitos) → padrão CNJ NNNNNNN-DD.AAAA.J.TT.OOOO
function formatarCNJ(num) {
    const d = String(num || '').replace(/\D/g, '');
    if (d.length !== 20) return num;
    return `${d.slice(0,7)}-${d.slice(7,9)}.${d.slice(9,13)}.${d.slice(13,14)}.${d.slice(14,16)}.${d.slice(16,20)}`;
}

// Gera URL direta do processo no portal do tribunal
function gerarLinkTribunal(processo) {
    const raw = (processo.numero_raw || processo.numero || '').replace(/\D/g, '');
    const cnj = processo.numero && processo.numero.includes('-') ? processo.numero : formatarCNJ(raw);
    const tribunalRaw = processo.tribunal || processo.tribunal_descricao || '';
    const sigla = normalizarTribunal(tribunalRaw);
    if (!sigla || !raw) return null;
    const fn = TRIBUNAL_URL_FN[sigla];
    if (!fn) return null;
    return fn(cnj, raw);
}

// ═══════════════════════════════════════════════════════════
// Gerar arquivo detalhes.html — fundo escuro, links clicáveis
// ═══════════════════════════════════════════════════════════
function gerarDetalhesHtml(lista, query, label) {
    const labelTopo = query.tipo === 'oab' ? `OAB: ${query.uf} ${query.numero}` : label;
    const agora = new Date().toLocaleString('pt-BR');

    function esc(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function blocoPartes(partes, titulo, fallback) {
        const filtro = partes || [];
        if (filtro.length === 0 && !fallback) return '';
        let h = `<div class="secao"><div class="secao-titulo">${titulo}</div>`;
        if (filtro.length > 0) {
            for (const parte of filtro) {
                h += `<div class="parte">`;
                h += `<span class="campo">NOME:</span> <span class="valor destaque">${esc(parte.nome) || 'N/A'}</span><br>`;
                if (parte.tipo || parte.polo) h += `<span class="campo">TIPO:</span> <span class="valor">${esc(parte.tipo || parte.polo)}</span><br>`;
                if (parte.cpf)     h += `<span class="campo">CPF:</span> <span class="valor">${esc(parte.cpf)}</span><br>`;
                if (parte.cnpj)    h += `<span class="campo">CNPJ:</span> <span class="valor">${esc(parte.cnpj)}</span><br>`;
                const tels = [];
                if (parte.telefone) tels.push(parte.telefone);
                if (parte.telefones) tels.push(...parte.telefones);
                tels.forEach((t, i) => {
                    h += `<span class="campo">📞 TELEFONE:</span> <span class="valor tel">${esc(t)}</span><br>`;
                });
                if (parte.email)    h += `<span class="campo">E-MAIL:</span> <span class="valor">${esc(parte.email)}</span><br>`;
                if (parte.endereco) h += `<span class="campo">ENDEREÇO:</span> <span class="valor">${esc(parte.endereco)}</span><br>`;
                if (parte.advogados && parte.advogados.length > 0) {
                    for (const adv of parte.advogados) {
                        const nomeAdv = typeof adv === 'string' ? adv : (adv.nome || '');
                        const oabAdv  = typeof adv === 'object' ? (adv.oab  || '') : '';
                        const cpfAdv  = typeof adv === 'object' ? (adv.cpf  || '') : '';
                        const telAdv  = typeof adv === 'object' ? (adv.telefone || '') : '';
                        const emailAdv= typeof adv === 'object' ? (adv.email || '') : '';
                        h += `<span class="campo">⚖️ ADVOGADO:</span> <span class="valor adv">${esc(nomeAdv)}`;
                        if (oabAdv)  h += ` &mdash; OAB: ${esc(oabAdv)}`;
                        if (cpfAdv)  h += ` &mdash; CPF: ${esc(cpfAdv)}`;
                        h += `</span><br>`;
                        if (telAdv)   h += `&nbsp;&nbsp;&nbsp;<span class="campo">📞 TEL ADV:</span> <span class="valor tel">${esc(telAdv)}</span><br>`;
                        if (emailAdv) h += `&nbsp;&nbsp;&nbsp;<span class="campo">EMAIL ADV:</span> <span class="valor">${esc(emailAdv)}</span><br>`;
                    }
                }
                h += `</div>`;
            }
        } else if (fallback) {
            h += `<div class="parte"><span class="campo">NOME:</span> <span class="valor destaque">${esc(fallback)}</span></div>`;
        }
        h += `</div>`;
        return h;
    }

    let cards = '';
    for (let i = 0; i < lista.length; i++) {
        const p = lista[i];
        const num = p.numero || 'N/A';
        const linkTribunal = gerarLinkTribunal(p);
        const nomeTribunal = esc(p.tribunal || p.tribunal_descricao || 'N/A');

        const poloAtivo = (p.partes || []).filter(pt => {
            const tipo = (pt.tipo || pt.polo || '').toLowerCase();
            return tipo.includes('ativo') || tipo.includes('autor') || tipo.includes('requerente') || tipo.includes('impugnante');
        });
        const poloPassivo = (p.partes || []).filter(pt => {
            const tipo = (pt.tipo || pt.polo || '').toLowerCase();
            return tipo.includes('passivo') || tipo.includes('reu') || tipo.includes('réu') || tipo.includes('requerido') || tipo.includes('impugnado');
        });

        cards += `
        <div class="card">
            <div class="card-header">
                <span class="processo-num">${esc(num)}</span>
                <span class="idx">${i + 1} / ${lista.length}</span>
            </div>

            <div class="info-grid">
                <div><span class="campo">TRIBUNAL:</span> <span class="valor">${nomeTribunal}</span></div>
                ${linkTribunal
                    ? `<div><span class="campo">🔗 LINK DO TRIBUNAL:</span> <a class="link" href="${esc(linkTribunal)}" target="_blank">${esc(linkTribunal)}</a></div>`
                    : ''}
                ${p.classe    ? `<div><span class="campo">CLASSE:</span> <span class="valor">${esc(p.classe)}</span></div>` : ''}
                ${p.assunto   ? `<div><span class="campo">ASSUNTO:</span> <span class="valor">${esc(p.assunto)}</span></div>` : ''}
                ${p.area      ? `<div><span class="campo">ÁREA:</span> <span class="valor">${esc(p.area)}</span></div>` : ''}
                ${p.grau      ? `<div><span class="campo">GRAU:</span> <span class="valor">${esc(p.grau)}</span></div>` : ''}
                ${p.situacao  ? `<div><span class="campo">SITUAÇÃO:</span> <span class="valor">${esc(p.situacao)}</span></div>` : ''}
                ${p.segredo_justica ? `<div><span class="campo">🔒 SEGREDO DE JUSTIÇA</span></div>` : ''}
                ${p.orgaoJulgador ? `<div><span class="campo">ÓRGÃO JULGADOR:</span> <span class="valor">${esc(p.orgaoJulgador)}</span></div>` : ''}
                ${p.relator   ? `<div><span class="campo">RELATOR:</span> <span class="valor">${esc(p.relator)}</span></div>` : ''}
                ${p.valor_causa ? `<div><span class="campo">💰 VALOR DA CAUSA:</span> <span class="valor destaque">${esc(p.valor_causa)}</span></div>` : ''}
                ${p.data_distribuicao ? `<div><span class="campo">DATA DISTRIBUIÇÃO:</span> <span class="valor">${esc(p.data_distribuicao)}</span></div>` : ''}
                ${p.data_ultima_movimentacao ? `<div><span class="campo">ÚLT. MOVIMENTAÇÃO:</span> <span class="valor">${esc(p.data_ultima_movimentacao)}</span></div>` : ''}
                ${p.data      ? `<div><span class="campo">ÚLTIMA ATUALIZAÇÃO:</span> <span class="valor">${esc(p.data)}</span></div>` : ''}
                ${p.quantidade_movimentacoes ? `<div><span class="campo">TOTAL MOVIMENTAÇÕES:</span> <span class="valor">${esc(p.quantidade_movimentacoes)}</span></div>` : ''}
                ${p.sistema   ? `<div><span class="campo">SISTEMA:</span> <span class="valor">${esc(p.sistema)}</span></div>` : ''}
                ${p.fonte     ? `<div><span class="campo">FONTE:</span> <span class="valor">${esc(p.fonte)}</span></div>` : ''}
            </div>

            ${p.movimentacoes && p.movimentacoes.length > 0 ? (() => {
                const ult = p.movimentacoes[0];
                return `<div class="secao">
                    <div class="secao-titulo">ÚLTIMA MOVIMENTAÇÃO</div>
                    <div class="parte">
                        <span class="campo">DATA:</span> <span class="valor">${esc(ult.data) || 'N/A'}</span><br>
                        <span class="campo">DESCRIÇÃO:</span> <span class="valor">${esc(ult.descricao || ult.texto) || 'N/A'}</span>
                    </div>
                </div>`;
            })() : ''}

            ${blocoPartes(poloAtivo, 'POLO ATIVO', p.polo_ativo)}
            ${blocoPartes(poloPassivo, 'POLO PASSIVO', p.polo_passivo)}

            ${p.movimentacoes && p.movimentacoes.length > 1 ? `
            <div class="secao">
                <div class="secao-titulo">MOVIMENTAÇÕES (${p.movimentacoes.length} total)</div>
                <table class="movs">
                    ${p.movimentacoes.slice(0, 50).map(m =>
                        `<tr>
                          <td class="mov-data">${esc(m.data) || ''}</td>
                          <td class="mov-desc">${esc(m.descricao || m.texto) || ''}${m.complemento ? `<br><span class="mov-comp">${esc(m.complemento)}</span>` : ''}</td>
                        </tr>`
                    ).join('')}
                </table>
            </div>` : ''}
        </div>`;
    }

    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Processos — ${esc(labelTopo)}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #0d1117; color: #e6edf3; font-family: 'Segoe UI', Arial, sans-serif; font-size: 14px; padding: 20px; }
  h1 { font-size: 18px; color: #58a6ff; margin-bottom: 4px; }
  .subtitulo { color: #8b949e; font-size: 13px; margin-bottom: 24px; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 20px; margin-bottom: 20px; }
  .card-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; border-bottom: 1px solid #30363d; padding-bottom: 10px; }
  .processo-num { font-size: 15px; font-weight: bold; color: #f0f6fc; letter-spacing: .5px; }
  .idx { color: #8b949e; font-size: 12px; }
  .info-grid { display: grid; grid-template-columns: 1fr; gap: 5px; margin-bottom: 14px; }
  .campo { color: #8b949e; font-size: 12px; text-transform: uppercase; letter-spacing: .4px; }
  .valor { color: #e6edf3; }
  .valor.destaque { color: #f0f6fc; font-weight: 600; }
  .valor.tel { color: #79c0ff; font-weight: 600; }
  .valor.adv { color: #d2a8ff; }
  .link { color: #58a6ff; text-decoration: none; word-break: break-all; }
  .link:hover { text-decoration: underline; color: #79c0ff; }
  .secao { background: #0d1117; border-radius: 6px; padding: 12px; margin-top: 12px; }
  .secao-titulo { color: #3fb950; font-size: 12px; font-weight: bold; text-transform: uppercase; letter-spacing: .6px; margin-bottom: 8px; }
  .parte { padding: 8px 0; border-bottom: 1px solid #21262d; line-height: 1.7; }
  .parte:last-child { border-bottom: none; }
  table.movs { width: 100%; border-collapse: collapse; margin-top: 4px; }
  .mov-data { color: #8b949e; font-size: 12px; white-space: nowrap; padding: 4px 10px 4px 0; vertical-align: top; min-width: 110px; }
  .mov-desc { color: #e6edf3; font-size: 13px; padding: 4px 0; }
  .mov-comp { color: #8b949e; font-size: 12px; font-style: italic; }
  .rodape { color: #484f58; font-size: 11px; text-align: center; margin-top: 30px; }
</style>
</head>
<body>
  <h1>Processos — ${esc(labelTopo)}</h1>
  <div class="subtitulo">Gerado em: ${agora} &nbsp;·&nbsp; ${lista.length} processo(s)</div>
  ${cards}
  <div class="rodape">Gerado automaticamente</div>
</body>
</html>`;
}

// ═══════════════════════════════════════════════════════════
// Gerar conteúdo do detalhes.txt com links de tribunal clicáveis
// ═══════════════════════════════════════════════════════════
function gerarDetalhesTxt(lista, query, label) {
    const linhas = [];
    const separador = '═'.repeat(60);

    // Cabeçalho
    linhas.push(separador);
    const labelTopo = query.tipo === 'oab' ? `OAB: ${query.uf} ${query.numero}` : label;
    linhas.push(`  PROCESSOS — ${labelTopo}`);
    linhas.push(`  Gerado em: ${new Date().toLocaleString('pt-BR')}`);
    linhas.push(`  Total: ${lista.length} processo(s)`);
    linhas.push(separador);
    linhas.push('');

    for (let i = 0; i < lista.length; i++) {
        const p = lista[i];
        const num = p.numero || 'N/A';

        if (i > 0) {
            linhas.push('');
            linhas.push(separador);
            linhas.push('');
        }

        linhas.push(`PROCESSO ${i + 1} de ${lista.length}`);
        linhas.push(`NUMERO: ${num}`);

        // Link direto do tribunal — o link clicável que o usuário pediu
        const linkTribunal = gerarLinkTribunal(p);
        const nomeTribunal = p.tribunal || p.tribunal_descricao || 'N/A';
        linhas.push(`TRIBUNAL: ${nomeTribunal}`);
        if (linkTribunal) {
            linhas.push(`LINK TRIBUNAL: ${linkTribunal}`);
        }

        if (p.classe) linhas.push(`CLASSE: ${p.classe}`);
        if (p.assunto) linhas.push(`ASSUNTO: ${p.assunto}`);
        if (p.grau) linhas.push(`GRAU: ${p.grau}`);
        if (p.orgaoJulgador) linhas.push(`ORGAO JULGADOR: ${p.orgaoJulgador}`);
        if (p.valor_causa) linhas.push(`VALOR DA CAUSA: ${p.valor_causa}`);
        if (p.data_distribuicao) linhas.push(`DATA DISTRIBUICAO: ${p.data_distribuicao}`);
        if (p.data) linhas.push(`ULTIMA ATUALIZACAO: ${p.data}`);

        // Última movimentação
        if (p.movimentacoes && p.movimentacoes.length > 0) {
            const ultima = p.movimentacoes[0];
            linhas.push('');
            linhas.push('ULTIMA MOVIMENTACAO:');
            linhas.push(`  DATA: ${ultima.data || 'N/A'}`);
            linhas.push(`  DESCRICAO: ${ultima.descricao || ultima.texto || 'N/A'}`);
        }

        linhas.push('');

        // Polo Ativo
        const poloAtivo = (p.partes || []).filter(pt => {
            const tipo = (pt.tipo || pt.polo || '').toLowerCase();
            return tipo.includes('ativo') || tipo.includes('autor') || tipo.includes('requerente') || tipo.includes('impugnante');
        });

        if (poloAtivo.length > 0 || p.polo_ativo) {
            linhas.push('POLO ATIVO:');
            if (poloAtivo.length > 0) {
                for (const parte of poloAtivo) {
                    linhas.push(`  NOME: ${parte.nome || 'N/A'}`);
                    if (parte.cpf) linhas.push(`  DOC: ${parte.cpf}`);
                    if (parte.cnpj) linhas.push(`  DOC: ${parte.cnpj}`);
                    const tels = [];
                    if (parte.telefone) tels.push(parte.telefone);
                    if (parte.telefones) tels.push(...parte.telefones);
                    if (tels.length > 0) {
                        tels.forEach((t, idx) => linhas.push(`  TELEFONE ${idx + 1}: ${t}`));
                    }
                    if (parte.advogados && parte.advogados.length > 0) {
                        for (const adv of parte.advogados) {
                            const nomeAdv = typeof adv === 'string' ? adv : (adv.nome || '');
                            const oabAdv = typeof adv === 'object' ? (adv.oab || adv.cpf || '') : '';
                            linhas.push(`  ADVOGADO: ${nomeAdv}${oabAdv ? ' — OAB/CPF: ' + oabAdv : ''}`);
                        }
                    }
                }
            } else if (p.polo_ativo) {
                linhas.push(`  NOME: ${p.polo_ativo}`);
            }
        }

        // Polo Passivo
        const poloPassivo = (p.partes || []).filter(pt => {
            const tipo = (pt.tipo || pt.polo || '').toLowerCase();
            return tipo.includes('passivo') || tipo.includes('reu') || tipo.includes('r\u00e9u') || tipo.includes('requerido') || tipo.includes('impugnado');
        });

        if (poloPassivo.length > 0 || p.polo_passivo) {
            linhas.push('');
            linhas.push('POLO PASSIVO:');
            if (poloPassivo.length > 0) {
                for (const parte of poloPassivo) {
                    linhas.push(`  NOME: ${parte.nome || 'N/A'}`);
                    if (parte.cpf) linhas.push(`  DOC: ${parte.cpf}`);
                    if (parte.cnpj) linhas.push(`  DOC: ${parte.cnpj}`);
                    const tels = [];
                    if (parte.telefone) tels.push(parte.telefone);
                    if (parte.telefones) tels.push(...parte.telefones);
                    if (tels.length > 0) {
                        tels.forEach((t, idx) => linhas.push(`  TELEFONE ${idx + 1}: ${t}`));
                    }
                    if (parte.advogados && parte.advogados.length > 0) {
                        for (const adv of parte.advogados) {
                            const nomeAdv = typeof adv === 'string' ? adv : (adv.nome || '');
                            const oabAdv = typeof adv === 'object' ? (adv.oab || adv.cpf || '') : '';
                            linhas.push(`  ADVOGADO: ${nomeAdv}${oabAdv ? ' — OAB/CPF: ' + oabAdv : ''}`);
                        }
                    }
                }
            } else if (p.polo_passivo) {
                linhas.push(`  NOME: ${p.polo_passivo}`);
            }
        }

        // Movimentações completas (até 30)
        if (p.movimentacoes && p.movimentacoes.length > 1) {
            linhas.push('');
            linhas.push(`MOVIMENTACOES (${p.movimentacoes.length} total):`);
            for (const mov of p.movimentacoes.slice(0, 30)) {
                linhas.push(`  ${mov.data || ''} — ${mov.descricao || mov.texto || ''}`);
            }
        }
    }

    linhas.push('');
    linhas.push(separador);
    linhas.push(`Gerado em: ${new Date().toLocaleString('pt-BR')}`);

    return linhas.join('\n');
}

// ═══════════════════════════════════════════════════════════
// Gerar conteúdo do arquivo .txt com todos os detalhes
// ═══════════════════════════════════════════════════════════
function gerarArquivoDetalhes(lista, query, label) {
    const linhas = [];
    const separador = '═'.repeat(60);
    const separadorFino = '─'.repeat(60);

    // Cabeçalho
    linhas.push(separador);
    linhas.push(`  RELATÓRIO DE PROCESSOS - ${label}`);
    linhas.push(`  Gerado em: ${new Date().toLocaleString('pt-BR')}`);
    linhas.push(`  Total de processos: ${lista.length}`);
    linhas.push(separador);
    linhas.push('');

    // Resumo de telefones encontrados
    const todosTelefones = coletarTelefones(lista);
    if (todosTelefones.length > 0) {
        linhas.push('📞 TELEFONES ENCONTRADOS:');
        for (const tel of todosTelefones) {
            linhas.push(`  ${tel.nome}: ${tel.numero}`);
        }
        linhas.push('');
        linhas.push(separadorFino);
        linhas.push('');
    }

    // Detalhes de cada processo
    for (let i = 0; i < lista.length; i++) {
        const p = lista[i];
        
        linhas.push(`PROCESSO ${i + 1} de ${lista.length}`);
        linhas.push(separadorFino);
        linhas.push(`Número: ${p.numero || 'N/A'}`);
        // Link público para visualizar o processo completo
        if (p.numero && BASE_URL) {
            linhas.push(`LINK: ${BASE_URL}/processo/${encodeURIComponent(p.numero)}`);
        }
        linhas.push(`Tribunal: ${p.tribunal || p.tribunal_descricao || 'N/A'}`);
        if (p.classe) linhas.push(`Classe: ${p.classe}`);
        if (p.assunto) linhas.push(`Assunto: ${p.assunto}`);
        if (p.area) linhas.push(`Área: ${p.area}`);
        if (p.grau) linhas.push(`Grau: ${p.grau}`);
        if (p.situacao) linhas.push(`Situação: ${p.situacao}`);
        if (p.orgaoJulgador) linhas.push(`Órgão Julgador: ${p.orgaoJulgador}`);
        if (p.relator) linhas.push(`Relator: ${p.relator}`);
        if (p.valor_causa) linhas.push(`Valor da Causa: ${p.valor_causa}`);
        if (p.polo_ativo) linhas.push(`Polo Ativo (Autor): ${p.polo_ativo}`);
        if (p.polo_passivo) linhas.push(`Polo Passivo (Réu): ${p.polo_passivo}`);
        if (p.fase) linhas.push(`Fase: ${p.fase}`);
        if (p.origem) linhas.push(`Origem: ${p.origem}`);
        if (p.sistema) linhas.push(`Sistema: ${p.sistema}`);
        if (p.estado) linhas.push(`Estado: ${p.estado}`);
        if (p.unidade) linhas.push(`Unidade: ${p.unidade}`);
        if (p.segredo_justica) linhas.push(`Segredo de Justiça: Sim`);
        if (p.data) linhas.push(`Data de Início: ${p.data}`);
        if (p.data_ultima_movimentacao) linhas.push(`Última Movimentação: ${p.data_ultima_movimentacao}`);
        if (p.quantidade_movimentacoes) linhas.push(`Total de Movimentações: ${p.quantidade_movimentacoes}`);
        if (p.fonte) linhas.push(`Fonte: ${p.fonte}`);

        // Partes detalhadas com telefones
        if (p.partes && p.partes.length > 0) {
            linhas.push('');
            linhas.push('  PARTES E ADVOGADOS:');
            for (const parte of p.partes) {
                const tipo = parte.tipo || parte.polo || 'Parte';
                linhas.push(`  [${tipo}] ${parte.nome || 'N/A'}`);
                if (parte.cpf) linhas.push(`    CPF: ${parte.cpf}`);
                if (parte.cnpj) linhas.push(`    CNPJ: ${parte.cnpj}`);
                if (parte.telefone) linhas.push(`    📞 Tel: ${parte.telefone}`);
                if (parte.email) linhas.push(`    📧 Email: ${parte.email}`);
                if (parte.endereco) linhas.push(`    📍 Endereço: ${parte.endereco}`);
                if (parte.advogados && parte.advogados.length > 0) {
                    for (const adv of parte.advogados) {
                        linhas.push(`    👨‍⚖️ Advogado: ${typeof adv === 'string' ? adv : adv.nome || adv}`);
                        if (typeof adv === 'object' && adv.oab) linhas.push(`      OAB: ${adv.oab}`);
                        if (typeof adv === 'object' && adv.telefone) linhas.push(`      📞 Tel: ${adv.telefone}`);
                    }
                }
            }
        }

        // Informações complementares
        if (p.info_complementares && Object.keys(p.info_complementares).length > 0) {
            linhas.push('');
            linhas.push('  INFORMAÇÕES COMPLEMENTARES:');
            for (const [chave, valor] of Object.entries(p.info_complementares)) {
                const label2 = chave.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                linhas.push(`  ${label2}: ${valor}`);
            }
        }

        // Movimentações
        if (p.movimentacoes && p.movimentacoes.length > 0) {
            linhas.push('');
            linhas.push(`  MOVIMENTAÇÕES (${p.movimentacoes.length}):`);
            for (const mov of p.movimentacoes.slice(0, 30)) {
                linhas.push(`  ${mov.data || ''} — ${mov.descricao || mov.texto || ''}`);
            }
        }

        linhas.push('');
        linhas.push(separador);
        linhas.push('');
    }

    // Rodapé
    linhas.push('Relatório gerado pelo Processo Bot CNJ');
    linhas.push(`Data: ${new Date().toLocaleString('pt-BR')}`);

    return linhas.join('\n');
}

// ═══════════════════════════════════════════════════════════
// Coletar telefones de todos os processos
// ═══════════════════════════════════════════════════════════
function coletarTelefones(lista) {
    const telefones = [];
    for (const p of lista) {
        if (p.partes) {
            for (const parte of p.partes) {
                if (parte.telefone) {
                    telefones.push({ nome: parte.nome, numero: parte.telefone });
                }
                if (parte.advogados) {
                    for (const adv of parte.advogados) {
                        if (typeof adv === 'object' && adv.telefone) {
                            telefones.push({ nome: adv.nome || parte.nome, numero: adv.telefone });
                        }
                    }
                }
            }
        }
    }
    return telefones;
}

// ═══════════════════════════════════════════════════════════
// Formatar resultado individual para mensagem do Telegram
// ═══════════════════════════════════════════════════════════
function formatarResultado(dados) {
    let msg = '';
    msg += `📄 *${dados.numero || 'N/A'}*\n`;
    msg += `🏛️ Tribunal: ${dados.tribunal || 'N/A'}\n`;
    if (dados.grau) msg += `📊 Grau: ${dados.grau}\n`;
    msg += `📚 Classe: ${dados.classe || 'N/A'}\n`;
    if (dados.assunto) msg += `📝 Assunto: ${dados.assunto}\n`;
    if (dados.area) msg += `📂 Área: ${dados.area}\n`;
    if (dados.situacao) msg += `📌 Situação: ${dados.situacao}\n`;
    if (dados.orgaoJulgador) msg += `⚖️ Órgão: ${dados.orgaoJulgador}\n`;
    if (dados.relator) msg += `👨‍⚖️ Relator: ${dados.relator}\n`;
    if (dados.valor_causa) msg += `💰 Valor: R$ ${dados.valor_causa}\n`;
    if (dados.polo_ativo) msg += `➡️ Autor: ${dados.polo_ativo}\n`;
    if (dados.polo_passivo) msg += `⬅️ Réu: ${dados.polo_passivo}\n`;
    
    if (dados.partes && dados.partes.length > 0) {
        msg += `\n👥 *Partes:*\n`;
        for (const parte of dados.partes.slice(0, 6)) {
            const tipo = parte.tipo || parte.polo || '';
            msg += `  • _${tipo}_: ${parte.nome}`;
            if (parte.advogados && parte.advogados.length > 0) {
                msg += ` (Adv: ${parte.advogados.slice(0, 2).map(a => typeof a === 'string' ? a : a.nome || a).join(', ')})`;
            }
            msg += `\n`;
        }
    }
    
    if (dados.fase) msg += `\n📋 Fase: ${dados.fase}`;
    if (dados.origem) msg += `\n📍 Origem: ${dados.origem}`;
    if (dados.sistema) msg += `\n💻 Sistema: ${dados.sistema}`;
    if (dados.segredo_justica) msg += `\n🔒 Segredo de Justiça`;
    if (dados.quantidade_movimentacoes) msg += `\n📊 ${dados.quantidade_movimentacoes} movimentações`;
    if (dados.fonte) msg += `\n🔍 Fonte: ${dados.fonte}`;
    msg += `\n🕒 Atualizado: ${dados.data_ultima_movimentacao || dados.data || 'N/A'}`;
    return msg;
}

async function carregarBots() {
    // Apenas carrega bots de usuários ATIVOS (não bloqueados)
    const res = await pool.query(
        "SELECT * FROM usuarios WHERE bot_token IS NOT NULL AND bot_token != '' AND ativo = true"
    );

    for (let user of res.rows) {
        try {
            await iniciarBot(user.bot_token, user.id);
        } catch (err) {
            console.error(`[BotManager] Erro ao iniciar bot userId=${user.id}:`, err.message);
        }
    }
}

// ── Parar bot de um usuário bloqueado ──
function pararBot(userId) {
    for (const [token, bot] of Object.entries(bots)) {
        if (bot.userId === userId) {
            try {
                bot.stopPolling();
            } catch (e) { /* polling pode já estar parado */ }
            try {
                bot.deleteWebHook();
            } catch (e) { /* webhook pode não existir */ }
            delete bots[token];
            console.log(`[BotManager] 🛑 Bot parado para userId=${userId} (bloqueado)`);
            return true;
        }
    }
    return false;
}

module.exports = { carregarBots, iniciarBot, pararBot, bots };
