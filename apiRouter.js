const renderApi = require('./services/renderApi');
const datajud = require('./services/datajud');
const escavador = require('./services/escavador');
const jusbrasil = require('./services/jusbrasil');
const vigilant = require('./services/vigilant');

// Serviços extra pagos (vazios — usuário pode adicionar APIs próprias no painel)
const servicosPagos = [];

async function consultarEscavador(query) {
    if (!process.env.ESCAVADOR_API_KEY) return [];
    try {
        console.log('[apiRouter] ⚡ Consultando Escavador Business...');
        const resultado = await escavador.consultar(query);
        if (Array.isArray(resultado) && resultado.length > 0) {
            resultado.forEach(r => r.fonte = escavador.nome);
            console.log(`[apiRouter] 📦 Escavador: ${resultado.length} processo(s)`);
            return resultado;
        }
    } catch (err) {
        console.error('[apiRouter] ❌ Erro Escavador:', err.response?.data || err.message);
    }
    return [];
}

// query = { tipo, uf, numero, texto, original } ou string
async function consultarProcesso(query, user) {
    const q = typeof query === 'string' ? { tipo: 'processo', numero: query, original: query } : query;
    const modo = user?.modo || 'gratis';
    const permitePago = modo === 'pago' || modo === 'hibrido';

    console.log(`[apiRouter] Modo: ${modo}, Tipo: ${q.tipo}, Query:`, q.original || q.numero || q.texto);

    // ── BUSCA POR NÚMERO DE PROCESSO ──────────────────────
    // DataJud gratuito primeiro; Escavador Business como fallback pago.
    if (q.tipo === 'processo' && (q.numero || q.original)) {
        try {
            console.log('[apiRouter] ⚡ Consultando DataJud (CNJ)...');
            const dj = await datajud.consultar(q);
            if (Array.isArray(dj) && dj.length > 0) {
                dj.forEach(r => r.fonte = datajud.nome);
                return dj;
            }
        } catch (err) {
            console.error('[apiRouter] ❌ Erro DataJud:', err.message);
        }

        if (permitePago) {
            const ev = await consultarEscavador(q);
            if (ev.length) return ev;
        }

        console.log('[apiRouter] ⚠️ DataJud/Escavador sem resultado; tentando RenderAPI...');
        try {
            const render = await renderApi.consultar(q);
            if (Array.isArray(render) && render.length > 0) {
                render.forEach(r => r.fonte = renderApi.nome);
                return render;
            }
            if (render && typeof render === 'object' && render.numero) {
                render.fonte = renderApi.nome;
                return [render];
            }
        } catch (err) {
            console.error('[apiRouter] ❌ Erro RenderAPI processo:', err.response?.data || err.message);
        }
        return [];
    }

    // ── BUSCA POR OAB ────────────────────────────────────
    if (q.tipo === 'oab') {
        if (permitePago) {
            const ev = await consultarEscavador(q);
            if (ev.length) return ev;
        }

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
    // Escavador Business (pago) antes dos serviços alternativos.
    if (permitePago) {
        const ev = await consultarEscavador(q);
        if (ev.length) return ev;
    }

    try {
        console.log('[apiRouter] ⚡ Consultando RenderAPI...');
        const render = await renderApi.consultar(q);

        if (Array.isArray(render) && render.length > 0) {
            render.forEach(r => r.fonte = renderApi.nome);
            return render;
        }

        if (render && typeof render === 'object' && !Array.isArray(render) && render.numero) {
            render.fonte = renderApi.nome;
            return [render];
        }
    } catch (err) {
        console.error('[apiRouter] ❌ Erro RenderAPI:', err.response?.data || err.message);
    }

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

    if (permitePago) {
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
