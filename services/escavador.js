const axios = require('axios');

const API_KEY = process.env.ESCAVADOR_API_KEY || '';
const BASE = 'https://api.escavador.com/api/v2';

function getHeaders() {
    return {
        Authorization: `Bearer ${API_KEY}`,
        Accept: 'application/json',
        'Content-Type': 'application/json'
    };
}

console.log(`[Escavador] API Key: ${API_KEY ? 'CONFIGURADA' : 'NÃO CONFIGURADA'}`);

function extrairProcessos(data) {
    if (!data) return [];
    if (Array.isArray(data)) return data;
    return data.items || data.data || data.resultados || [];
}

function formatar(p) {
    const fonte = p.fontes?.[0] || {};
    const capa = fonte.capa || {};
    const envolvidos = p.envolvidos || fonte.envolvidos || [];
    const partes = envolvidos.map(e => ({
        nome: e.nome || '',
        tipo: e.tipo_normalizado || e.tipo || '',
        polo: e.polo || '',
        tipo_pessoa: e.tipo_pessoa || '',
        cpf: e.cpf || '',
        cnpj: e.cnpj || '',
        advogados: (e.advogados || []).map(a => ({
            nome: a.nome || (typeof a === 'string' ? a : ''),
            oab: a.oab || a.oab_numero || ''
        }))
    }));

    const infoComp = {};
    for (const info of (capa.informacoes_complementares || [])) {
        const chave = (info.tipo || '').toLowerCase().replace(/[^a-z0-9]/g, '_');
        infoComp[chave] = info.valor;
    }

    return {
        numero: p.numero_cnj || p.numeroProcesso || p.numero || '',
        tribunal: fonte.sigla || fonte.nome || p.tribunal?.sigla || p.tribunal || '',
        tribunal_descricao: fonte.descricao || fonte.nome || '',
        classe: capa.classe || p.classe || '',
        assunto: capa.assunto || capa.assunto_principal_normalizado?.path_completo || '',
        area: capa.area || '',
        data: p.data_inicio || capa.data_distribuicao || p.data || '',
        data_ultima_movimentacao: p.data_ultima_movimentacao || fonte.data_ultima_movimentacao || '',
        grau: fonte.grau_formatado || p.grau || '',
        orgaoJulgador: capa.orgao_julgador || p.orgao || '',
        situacao: capa.situacao || fonte.status_predito || '',
        polo_ativo: p.titulo_polo_ativo || '',
        polo_passivo: p.titulo_polo_passivo || '',
        sistema: fonte.sistema || '',
        valor_causa: capa.valor_causa?.valor_formatado || '',
        segredo_justica: fonte.segredo_justica === true,
        url: fonte.url || p.url || '',
        quantidade_movimentacoes: p.quantidade_movimentacoes || fonte.quantidade_movimentacoes || 0,
        estado: p.estado_origem?.nome || p.estado_origem?.sigla || '',
        unidade: p.unidade_origem?.nome || '',
        partes,
        info_complementares: infoComp,
        relator: infoComp.relator || '',
        fase: infoComp.fase || '',
        origem: infoComp.origem || '',
        _score: null
    };
}

async function buscarPaginas(url, params, limite = 5) {
    const resultados = [];
    let proximaUrl = url;
    let primeira = true;

    for (let pagina = 0; pagina < limite && proximaUrl; pagina++) {
        const response = await axios.get(proximaUrl, {
            params: primeira ? params : undefined,
            headers: getHeaders(),
            timeout: 30000
        });
        primeira = false;

        resultados.push(...extrairProcessos(response.data));
        proximaUrl = response.data?.links?.next || null;

        if (resultados.length >= 500) break;
    }

    return resultados.slice(0, 500).map(formatar);
}

async function consultar(query) {
    if (!API_KEY) return [];

    if (query.tipo === 'oab' && query.uf && query.numero) {
        return buscarPaginas(`${BASE}/advogado/processos`, {
            oab_estado: query.uf.toUpperCase(),
            oab_numero: query.numero
        });
    }

    if ((query.tipo === 'cpf' || query.tipo === 'cnpj') && query.numero) {
        return buscarPaginas(`${BASE}/envolvido/processos`, {
            cpf_cnpj: query.numero.replace(/\D/g, '')
        });
    }

    if (query.tipo === 'nome' && query.texto) {
        return buscarPaginas(`${BASE}/envolvido/processos`, {
            nome: query.texto
        });
    }

    const numero = typeof query === 'string' ? query : (query.numero || query.original);
    if (!numero) return [];
    const limpo = numero.replace(/\D/g, '');
    return consultarPorProcesso(limpo);
}

async function consultarPorProcesso(numero) {
    console.log(`[Escavador] Consultando processo CNJ: ${numero}`);
    try {
        const response = await axios.get(
            `${BASE}/processos/numero_cnj/${encodeURIComponent(numero)}`,
            { headers: getHeaders(), timeout: 30000 }
        );
        const processo = response.data;
        if (processo && (processo.numero_cnj || processo.numeroProcesso || processo.numero)) {
            return [formatar(processo)];
        }
        return [];
    } catch (err) {
        console.error('[Escavador] Erro ao consultar processo:', err.response?.status || err.message);
        return [];
    }
}

module.exports = { nome: 'Escavador', gratuito: false, consultar };
