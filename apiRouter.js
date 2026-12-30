const renderApi = require('./services/renderApi');
const datajud = require('./services/datajud');
const jusbrasil = require('./services/jusbrasil');
const vigilant = require('./services/vigilant');

// Serviços extra pagos (vazios — usuário pode adicionar APIs próprias no painel)
const servicosPagos = [];

// query = { tipo, uf, numero, texto, original } ou string
async function consultarProcesso(query, user) {

    const q = typeof query === 'string' ? { tipo: 'processo', numero: query, original: query } : query;
    const modo = user?.modo || 'gratis';

    console.log(`[apiRouter] Modo: ${modo}, Tipo: ${q.tipo}, Query:`, q.original || q.numero || q.texto);

    // ── BUSCA POR NÚMERO DE PROCESSO ──────────────────────
    // DataJud (CNJ oficial) primeiro → cobre TODOS os tribunais
    if (q.tipo === 'processo' && (q.numero || q.original)) {
        try {
            console.log('[apiRouter] ⚡ Consultando DataJud (CNJ)...');
            const dj = await datajud.consultar(q);
            console.log('[apiRouter] 📦 DataJud:', JSON.stringify(dj).substring(0, 500));
            if (Array.isArray(dj) && dj.length > 0) {
                dj.forEach(r => r.fonte = datajud.nome);
                return dj;
            }
        } catch (err) {
            console.error('[apiRouter] ❌ Erro DataJud:', err.message);
        }
        // Fallback: RenderAPI para processo
        console.log('[apiRouter] ⚡ DataJud sem resultado, tentando RenderAPI...');
    }

    // ── BUSCA POR OAB ────────────────────────────────────
    // 1. Jusbrasil (busca dedicada por OAB)
    // 2. RenderAPI (endpoint /buscar/oab)
    // 3. DataJud (fallback — busca textual no tribunal do estado)
    if (q.tipo === 'oab') {
        // Jusbrasil primeiro
        try {
            console.log('[apiRouter] ⚡ Consultando Jusbrasil (OAB)...');
            const jb = await jusbrasil.consultar(q);
            if (Array.isArray(jb) && jb.length > 0) {
                jb.forEach(r => r.fonte = jusbrasil.nome);
                return jb;
            }
        } catch (err) {
            console.error('[apiRouter] ❌ Erro Jusbrasil:', err.message);
        }
        // RenderAPI como fallback
        try {
            console.log('[apiRouter] ⚡ Consultando RenderAPI (OAB)...');
            const render = await renderApi.consultar(q);
            if (Array.isArray(render) && render.length > 0) {
                render.forEach(r => r.fonte = renderApi.nome);
                return render;
            }
        } catch (err) {
            console.error('[apiRouter] ❌ Erro RenderAPI OAB:', err.message);
        }
        // DataJud como último fallback
        try {
            console.log('[apiRouter] ⚡ Consultando DataJud (OAB fallback)...');
            const dj = await datajud.consultar(q);
            if (Array.isArray(dj) && dj.length > 0) {
                dj.forEach(r => r.fonte = datajud.nome);
                return dj;
            }
        } catch (err) {
            console.error('[apiRouter] ❌ Erro DataJud OAB:', err.message);
        }
        return [];
    }

    // ── BUSCA POR CPF / CNPJ / NOME ──────────────────────
    // RenderAPI primeiro → se falhar, DataJud como fallback
    try {
        console.log('[apiRouter] ⚡ Consultando RenderAPI...');
        const render = await renderApi.consultar(q);

        console.log('[apiRouter] 📦 RenderAPI:', JSON.stringify(render).substring(0, 1000));

        // Array com resultados
        if (Array.isArray(render) && render.length > 0) {
            render.forEach(r => r.fonte = renderApi.nome);
            return render;
        }

        // Objeto único
        if (render && typeof render === 'object' && !Array.isArray(render) && render.numero) {
            render.fonte = renderApi.nome;
            return [render];
        }

        console.log('[apiRouter] ⚠️ Nenhum resultado do RenderAPI');
    } catch (err) {
        console.error('[apiRouter] ❌ Erro RenderAPI:', err.response?.data || err.message);
    }

    // ── FALLBACK: DataJud para CPF / CNPJ ──────────────
    if (q.tipo === 'cpf' || q.tipo === 'cnpj') {
        try {
            console.log(`[apiRouter] ⚡ Fallback DataJud para ${q.tipo}...`);
            const dj = await datajud.consultar(q);
            if (Array.isArray(dj) && dj.length > 0) {
                dj.forEach(r => r.fonte = datajud.nome);
                return dj;
            }
        } catch (err) {
            console.error('[apiRouter] ❌ Erro DataJud fallback:', err.message);
        }
    }

    // ── FALLBACK: Vigilant (TrackJud) para CPF ───────────
    // Busca em todos os tribunais brasileiros via scraping (custa créditos)
    if (q.tipo === 'cpf') {
        try {
            console.log('[apiRouter] ⚡ Fallback Vigilant (CPF)...');
            const vig = await vigilant.consultar(q);
            if (Array.isArray(vig) && vig.length > 0) {
                vig.forEach(r => r.fonte = vigilant.nome);
                return vig;
            }
        } catch (err) {
            console.error('[apiRouter] ❌ Erro Vigilant:', err.message);
        }
    }

    // APIs extra do utilizador (modo pago/híbrido)
    if (modo === 'pago' || modo === 'hibrido') {
        console.log('[apiRouter] ⚡ Tentando APIs extra...');
        const extra = await buscarPagas(q);
        if (extra && extra.length > 0) return extra;
    }

    return [];
}

async function buscarPagas(query) {
    for (const servico of servicosPagos) {
        try {
            const resultado = await servico.consultar(query);
            if (resultado && resultado.length > 0) {
                resultado.forEach(r => r.fonte = servico.nome);
                return resultado;
            }
        } catch (err) {
            console.error(`[apiRouter] Erro no serviço ${servico.nome}:`, err.message);
        }
    }
    return null;
}

module.exports = { consultarProcesso };
