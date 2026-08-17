/**
 * tjspScraper.js
 * Busca dados complementares de processos no site público do TJSP:
 * nome das partes, advogados, valor da causa, classe.
 * Sem captcha, sem login, sem custo — funciona via HTTP puro.
 *
 * Uso:
 *   const { enriquecerProcessoTJSP } = require('./tjspScraper');
 *   const dadosCompletos = await enriquecerProcessoTJSP(processo);
 */

const https = require('https');

// ── Helpers ──────────────────────────────────────────────────────────────────

function htmlDecode(str) {
    if (!str) return '';
    return str
        .replace(/&acirc;/g, 'â').replace(/&atilde;/g, 'ã').replace(/&otilde;/g, 'õ')
        .replace(/&eacute;/g, 'é').replace(/&ecirc;/g, 'ê').replace(/&iacute;/g, 'í')
        .replace(/&oacute;/g, 'ó').replace(/&ocirc;/g, 'ô').replace(/&uacute;/g, 'ú')
        .replace(/&ccedil;/g, 'ç').replace(/&Aacute;/g, 'Á').replace(/&Atilde;/g, 'Ã')
        .replace(/&Eacute;/g, 'É').replace(/&Iacute;/g, 'Í').replace(/&Oacute;/g, 'Ó')
        .replace(/&Uacute;/g, 'Ú').replace(/&Ccedil;/g, 'Ç').replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .replace(/&nbsp;/g, ' ').replace(/&#\d+;/g, '').replace(/\s+/g, ' ').trim();
}

function formatarCNJ(num) {
    const d = String(num || '').replace(/\D/g, '');
    if (d.length !== 20) return num;
    return `${d.slice(0,7)}-${d.slice(7,9)}.${d.slice(9,13)}.${d.slice(13,14)}.${d.slice(14,16)}.${d.slice(16,20)}`;
}

function fetchHtml(url, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
                'Accept-Encoding': 'identity',
                'Connection': 'keep-alive',
            }
        }, (res) => {
            // Segue redirect manualmente se necessário
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                fetchHtml(res.headers.location, timeoutMs).then(resolve).catch(reject);
                return;
            }
            let data = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => resolve({ html: data, status: res.statusCode }));
        });
        req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('Timeout TJSP')); });
        req.on('error', reject);
    });
}

// ── Parser do HTML do TJSP ────────────────────────────────────────────────────

function parseTJSP(html) {
    const result = {
        partes: [],       // [{ nome, tipo, advogados: [{nome, oab}] }]
        valor_causa: null,
        classe: null,
        area: null,
        orgao: null,
        juiz: null,
        fonte: 'TJSP',
    };

    if (!html) return result;

    // ── Valor da causa ──
    const mValor = html.match(/id="valorAcaoProcesso"[^>]*>\s*([^<]+)/);
    if (mValor) {
        result.valor_causa = mValor[1].replace(/\s+/g, ' ').trim();
    }

    // ── Classe processual ──
    const mClasse = html.match(/id="classeProcesso"[^>]*>[\s\S]{0,200}?<span[^>]*>\s*([^<]+)/);
    if (mClasse) result.classe = htmlDecode(mClasse[1]);

    // ── Área ──
    const mArea = html.match(/id="areaProcesso"[^>]*>[\s\S]{0,200}?<span[^>]*>\s*([^<]+)/);
    if (mArea) result.area = htmlDecode(mArea[1]);

    // ── Órgão julgador ──
    const mOrgao = html.match(/id="orgaoJulgadorProcesso"[^>]*>[\s\S]{0,200}?<span[^>]*>\s*([^<]+)/);
    if (mOrgao) result.orgao = htmlDecode(mOrgao[1]);

    // ── Juiz / relator ──
    const mJuiz = html.match(/id="juizProcesso"[^>]*>[\s\S]{0,200}?<span[^>]*>\s*([^<]+)/);
    if (mJuiz) result.juiz = htmlDecode(mJuiz[1]);

    // ── Partes e advogados ──
    // O TJSP renderiza em tabela: cada linha tem polo (Requerente/Requerido),
    // nome da parte, e na linha seguinte os advogados.
    // Estratégia: extrai blocos de polo ativo e passivo
    const blocoPartes = html.match(/id="tableTodasPartes"[\s\S]+?(?=<\/table>)/);
    const htmlPartes  = blocoPartes ? blocoPartes[0] : html;

    // Extrai linhas de partes — cada <tr> com classe de polo
    const trRegex = /<tr[\s\S]*?<\/tr>/g;
    const trs = htmlPartes.match(trRegex) || [];

    let poloAtual = '';
    for (const tr of trs) {
        // Detecta polo
        const mPolo = tr.match(/class="[^"]*label[^"]*"[^>]*>\s*([^<]+)/i)
                   || tr.match(/>(Requerente|Requerido|Autor|R[ée]u|Impugnante|Impugnado|Exequente|Executado|Apelante|Apelado|Recorrente|Recorrido|Embargante|Embargado)[^<]*/i);
        if (mPolo) {
            poloAtual = htmlDecode(mPolo[1]).trim();
        }

        // Extrai nomes de partes
        const nomeParte = tr.match(/class="nomeParteEAdvogado"[^>]*>\s*\n?\s*([^\n<]{3,})/);
        if (nomeParte) {
            const nome = htmlDecode(nomeParte[1]).trim();
            if (nome && nome.length > 2 && !nome.toLowerCase().includes('advogado')) {
                // Busca advogados na mesma linha
                const advsRaw = tr.match(/Advogados?\(s?\):\s*([^<\n]+)/gi) || [];
                const advs = advsRaw.map(a => {
                    const txt = htmlDecode(a.replace(/Advogados?\(s?\):\s*/i, '').trim());
                    const mOAB = txt.match(/\(OAB\s*([\w\/]+)\)/i);
                    return {
                        nome: txt.replace(/\s*\(OAB[^)]+\)/i, '').trim(),
                        oab: mOAB ? mOAB[1] : ''
                    };
                }).filter(a => a.nome);

                // Evita duplicatas
                const jaExiste = result.partes.some(p => p.nome === nome);
                if (!jaExiste) {
                    result.partes.push({ nome, tipo: poloAtual, advogados: advs });
                }
            }
        }
    }

    // Fallback: se não achou partes pela tabela, pega nomes simples
    if (result.partes.length === 0) {
        const nomesRaw = html.match(/class="nomeParteEAdvogado"[^>]*>\s*\n?\s*([^\n<]{3,})/g) || [];
        const vistos = new Set();
        for (const m of nomesRaw) {
            const nome = htmlDecode(m.replace(/class="nomeParteEAdvogado"[^>]*>\s*\n?\s*/, '').trim());
            if (nome && nome.length > 2 && !vistos.has(nome)) {
                vistos.add(nome);
                result.partes.push({ nome, tipo: '', advogados: [] });
            }
        }
    }

    // Garante que advogados globais apareçam (fora da tabela de partes)
    const advsGlobais = html.match(/Advogados?\(s?\):\s*([^<\n]+)/gi) || [];
    const advsGlobaisUniq = [...new Set(advsGlobais.map(a =>
        htmlDecode(a.replace(/Advogados?\(s?\):\s*/i, '').trim())
    ))];
    // Adiciona advogados nas partes sem advogado (distribuição simples)
    for (const advTxt of advsGlobaisUniq) {
        const mOAB = advTxt.match(/\(OAB\s*([\w\/]+)\)/i);
        const advObj = {
            nome: advTxt.replace(/\s*\(OAB[^)]+\)/i, '').trim(),
            oab: mOAB ? mOAB[1] : ''
        };
        // Acrescenta em partes que ainda não têm advogado
        for (const p of result.partes) {
            const jaTemAdv = p.advogados.some(a => a.nome === advObj.nome);
            if (!jaTemAdv) p.advogados.push(advObj);
        }
    }

    return result;
}

// ── Função principal exportada ────────────────────────────────────────────────

/**
 * Recebe um objeto de processo (vindo do DataJud) e,
 * se for do TJSP, enriquece com dados do site público.
 * Retorna o processo com os campos adicionais preenchidos.
 * Nunca lança exceção — se falhar, retorna o processo original.
 */
async function enriquecerProcessoTJSP(processo) {
    const tribunal = (processo.tribunal || processo.tribunal_descricao || '').toUpperCase();
    if (!tribunal.includes('TJSP')) return processo;

    const raw = (processo.numero_raw || processo.numero || '').replace(/\D/g, '');
    const cnj = processo.numero && processo.numero.includes('-')
        ? processo.numero
        : formatarCNJ(raw);

    if (!cnj || cnj.length < 20) return processo;

    const url = `https://esaj.tjsp.jus.br/cpopg/search.do?conversationId=&cbPesquisa=NUMPROC` +
        `&dadosConsulta.valorConsultaNuUnificado=${encodeURIComponent(cnj)}` +
        `&dadosConsulta.localPesquisa.cdLocal=-1&dadosConsulta.tipoNuProcesso=UNIFICADO`;

    try {
        const { html, status } = await fetchHtml(url);
        if (status !== 200 || !html) return processo;

        // Detecta captcha ou bloqueio
        if (html.includes('captcha') || html.includes('robô') || html.includes('robot')) {
            console.warn('[TJSP Scraper] Captcha detectado para:', cnj);
            return processo;
        }

        const dados = parseTJSP(html);

        // Mescla com dados existentes, sem sobrescrever o que o DataJud já trouxe
        const enriquecido = { ...processo };

        if (dados.partes && dados.partes.length > 0 && (!processo.partes || processo.partes.length === 0)) {
            enriquecido.partes = dados.partes;
        }
        if (dados.valor_causa && !processo.valor_causa) {
            enriquecido.valor_causa = dados.valor_causa;
        }
        if (dados.classe && !processo.classe) {
            enriquecido.classe = dados.classe;
        }
        if (dados.area && !processo.area) {
            enriquecido.area = dados.area;
        }
        if (dados.orgao && !processo.orgaoJulgador) {
            enriquecido.orgaoJulgador = dados.orgao;
        }
        if (dados.juiz && !processo.relator) {
            enriquecido.relator = dados.juiz;
        }
        enriquecido.fonte_complemento = 'TJSP';

        console.log(`[TJSP Scraper] ✅ ${cnj} — partes: ${dados.partes.length}, valor: ${dados.valor_causa || 'N/A'}`);
        return enriquecido;

    } catch (err) {
        console.warn(`[TJSP Scraper] ⚠️ Falha em ${cnj}: ${err.message}`);
        return processo; // fallback silencioso
    }
}

/**
 * Enriquece uma lista de processos do TJSP em paralelo (máx 3 simultâneos).
 * Processos de outros tribunais são retornados sem alteração.
 */
async function enriquecerListaTJSP(lista) {
    const CONCORRENCIA = 3; // máx 3 requisições simultâneas para não ser bloqueado
    const resultado = [];

    for (let i = 0; i < lista.length; i += CONCORRENCIA) {
        const lote = lista.slice(i, i + CONCORRENCIA);
        const enriquecidos = await Promise.all(lote.map(p => enriquecerProcessoTJSP(p)));
        resultado.push(...enriquecidos);
        // Pequeno delay entre lotes para não sobrecarregar o TJSP
        if (i + CONCORRENCIA < lista.length) {
            await new Promise(r => setTimeout(r, 800));
        }
    }
    return resultado;
}

module.exports = { enriquecerProcessoTJSP, enriquecerListaTJSP };
