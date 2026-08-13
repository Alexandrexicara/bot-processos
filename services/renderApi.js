const axios = require('axios');

const API_KEY = 'busca-processos-dev-key-2024';
const BASE = 'https://busca-processos.onrender.com/api/v1';

const headers = {
    'Content-Type': 'application/json',
    'x-api-key': API_KEY
};

console.log(`[RenderAPI] 🔑 API Key configurada`);

function formatar(p) {
    // Mapeamento dos campos da API do Render para o formato padrão
    return {
        numero: p.numero || '',
        tribunal: p.tribunal || '',
        tribunal_descricao: p.tribunal_descricao || '',
        classe: p.classe || '',
        assunto: p.assunto || '',
        area: p.area || '',
        data: p.data || '',
        data_ultima_movimentacao: p.dataUltimaMovimentacao || p.data_ultima_movimentacao || '',
        grau: p.grau || '',
        orgaoJulgador: p.orgao || p.orgaoJulgador || '',
        situacao: p.situacao || '',
        polo_ativo: p.polo_ativo || '',
        polo_passivo: p.polo_passivo || '',
        sistema: p.sistema || '',
        valor_causa: p.valor || p.valor_causa || '',
        segredo_justica: p.segredo_justica || false,
        url: p.url || '',
        quantidade_movimentacoes: p.quantidade_movimentacoes || 0,
        estado: p.estado || '',
        unidade: p.unidade || '',
        partes: p.partes || [],
        info_complementares: p.info_complementares || {},
        relator: p.relator || '',
        fase: p.fase || '',
        origem: p.origem || '',
        _score: null
    };
}

async function consultar(query) {
    const q = typeof query === 'string' ? { tipo: 'processo', numero: query, original: query } : query;

    // OAB → endpoint POST /buscar/oab
    if (q.tipo === 'oab' && q.uf && q.numero) {
        return consultarOAB(q.uf.toUpperCase(), q.numero);
    }

    // Outros tipos não suportados ainda pela API do Render
    console.log(`[RenderAPI] ⚠️ Tipo ${q.tipo} não suportado ainda`);
    return [];
}

async function consultarOAB(estado, numero) {
    console.log(`[RenderAPI] 🔍 OAB: ${estado}/${numero}`);
    try {
        const res = await axios.post(`${BASE}/buscar/oab`, {
            estado,
            numero
        }, {
            headers,
            timeout: 30000
        });
        console.log(`[RenderAPI] STATUS: ${res.status}`);
        
        const data = res.data;
        // A API do Render retorna { sucesso: true, dados: { processos: [...] } }
        const processos = data?.dados?.processos || data?.processos || (Array.isArray(data) ? data : []);
        
        console.log(`[RenderAPI] ✅ ${processos.length} resultados`);
        return processos.map(formatar);
    } catch (err) {
        console.error('[RenderAPI] ❌ ERRO OAB:');
        console.error('   STATUS:', err.response?.status);
        console.error('   DATA:', JSON.stringify(err.response?.data).substring(0, 1000));
        console.error('   MESSAGE:', err.message);
        return [];
    }
}

module.exports = { nome: 'RenderAPI', gratuito: true, consultar };
