// Soluções Omega — Worker "prestadores"
// Serve o site (arquivos estáticos) e a API /api/* com banco central Cloudflare D1.
// Sem o banco ligado (binding DB), a API responde 503 e o site continua no modo navegador.
//
// Variáveis no Cloudflare (Worker > Settings > Variables and Secrets):
//   ADMIN_KEY  (Secret) — chave do Painel ADM. Nunca coloque no código nem no site.
//
// Correios (CWS) — preencha para ligar o frete SEDEX/PAC, a busca de CEP e o rastreio:
//   CORREIOS_USUARIO     (Text)   — usuário do Meu Correios (geralmente o CNPJ sem pontos)
//   CORREIOS_SENHA_API   (Secret) — senha de 40 caracteres gerada no CWS > Gestão de acesso a APIs
//   CORREIOS_CARTAO      (Text)   — número do cartão de postagem (Correios Empresas > Cartões de Postagens)
//   CORREIOS_CEP_ORIGEM  (Text)   — CEP de onde os livros saem (8 números)
//   Opcionais: CORREIOS_AMBIENTE = homologacao (testes) ou producao (padrão);
//              CORREIOS_SERVICOS = códigos e nomes, ex.: 03220:SEDEX,03298:PAC (padrão);
//              CORREIOS_PESO_LIVRO = peso de um livro embalado em gramas (padrão 400);
//              CORREIOS_MEDIDAS = comprimento x largura x altura de um livro em cm (padrão 23x16x3).
//   O frete usa, para cada livro físico, o que estiver preenchido no Painel ADM > Livros > Editar:
//   peso (g), altura, largura e espessura (cm) e CEP de origem. Se o livro não tiver, usa os
//   "Dados de entrega" do autor (painel do prestador) e, por fim, os padrões acima.
//
// Pagamento online (InfinitePay) e e-mail automático:
//   INFINITEPAY_HANDLE   (Text)   — sua InfiniteTag, sem o $ (ex.: voelivre)
//   INFINITEPAY_API_KEY  (Secret) — opcional, recomendada: chave inchk_... criada no app InfinitePay
//                         (Configurações do Checkout). Com ela a InfinitePay identifica a conta certa
//                         mesmo se a InfiniteTag mudar; os dois precisam ser da MESMA conta.
//   PAGARME_SECRET_KEY   (Secret) — chave secreta de PRODUÇÃO da Pagar.me (começa com sk_). A de teste
//                         (sk_test_) só funciona no botão "Testar Pagar.me" do ADM, nunca para o comprador.
//   MERCADOPAGO_ACCESS_TOKEN (Secret) — Access Token de PRODUÇÃO da aplicação criada em
//                         mercadopago.com.br/developers > Suas integrações (Checkout Pro). O aviso de
//                         pagamento (webhook) vai junto em cada cobrança: não precisa cadastrar no painel deles.
//   SITE_LIVROS          (Text)   — opcional, padrão https://livros.solucoesomega.com.br
//   RESEND_API_KEY       (Secret) — chave do Resend (resend.com) para mandar os e-mails; ou
//   BREVO_API_KEY        (Secret) — chave do Brevo (brevo.com), se preferir esse serviço
//   EMAIL_REMETENTE      (Text)   — ex.: Soluções Omega Livros <livros@solucoesomega.com.br> (domínio verificado no serviço)

const MAX_BODY = 45 * 1024 * 1024;   // tamanho máximo de uma requisição
const MAX_MIDIA = 15 * 1024 * 1024;  // tamanho máximo de um arquivo (imagem, vídeo ou PDF)
const PARTE = 1800 * 1024;           // D1 aceita até 2 MB por valor; arquivos maiores são divididos
const SESSAO_DIAS = 30;
const CONFIG_OK = ['banners_servicos', 'banners_livros', 'ocultos', 'catalogo', 'repasses', 'frete', 'google', 'pagamento', 'envios', 'nfe'];

const VERSAO_WORKER = '2026-12-23 Repasses-comissao + Rastreio-automatico + Teste-frete-autor + Cupons + Busca-vendas + Entregas-por-regiao + Avaliacoes-Google + Mercado-Pago + Categoria-do-prestador + Cancelamento-devolve-estoque + Cupom-por-autor-e-livro + Vale-na-loja + Envio-e-nota + Correios-DR + ADM-por-email + Aviso-remetente + Blog + Avaliacoes-na-pagina-do-livro + Pagarme + Operadora-no-ADM + Pix-cartao-boleto + Confere-MP + Avisos-do-pago + Pre-postagem + Excluir-nao-pagos + Confere-MP-2 + Centro-de-distribuicao + Baixar-ebook + Centro-por-livro + Catalogo-Google + Etiqueta-cancelada + Aviso-na-frente + Deposito-Correios + Teste-do-deposito + Nota-do-autor + Nota-automatica';
let schemaPronto = false;
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS contas (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pwd TEXT, status TEXT, dados TEXT NOT NULL, criado TEXT, atualizado TEXT)',
  'CREATE TABLE IF NOT EXISTS sessoes (token TEXT PRIMARY KEY, conta_id TEXT NOT NULL, expira INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS midias (id TEXT PRIMARY KEY, dono TEXT NOT NULL, mime TEXT, tamanho INTEGER, partes INTEGER, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS midia_partes (midia_id TEXT NOT NULL, n INTEGER NOT NULL, dados BLOB, PRIMARY KEY (midia_id, n))',
  'CREATE TABLE IF NOT EXISTS pedidos (id TEXT PRIMARY KEY, dados TEXT NOT NULL, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS cartas (id TEXT PRIMARY KEY, dados TEXT NOT NULL, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS avisos_estoque (id TEXT PRIMARY KEY, dados TEXT NOT NULL, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, dados TEXT NOT NULL, atualizado TEXT)',
  'CREATE TABLE IF NOT EXISTS tentativas (chave TEXT PRIMARY KEY, n INTEGER NOT NULL, ate INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS vales (codigo TEXT PRIMARY KEY, dados TEXT NOT NULL, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS administradores (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, nome TEXT, pwd TEXT NOT NULL, criado TEXT, ultimo TEXT)',
  'CREATE TABLE IF NOT EXISTS sessoes_adm (token TEXT PRIMARY KEY, adm_id TEXT NOT NULL, expira INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS docs_envio (id TEXT PRIMARY KEY, pdf TEXT NOT NULL, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS cupons (codigo TEXT PRIMARY KEY, dados TEXT NOT NULL, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS artigos (id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, status TEXT NOT NULL, dados TEXT NOT NULL, criado TEXT, publicado TEXT)',
  'CREATE TABLE IF NOT EXISTS leituras (codigo TEXT PRIMARY KEY, dados TEXT NOT NULL, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS arquivos (id TEXT PRIMARY KEY, dono TEXT NOT NULL, nome TEXT, mime TEXT, tamanho INTEGER, protegido INTEGER NOT NULL DEFAULT 0, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS leitores (email TEXT PRIMARY KEY, pwd TEXT NOT NULL, dados TEXT NOT NULL, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS sessoes_leitor (token TEXT PRIMARY KEY, email TEXT NOT NULL, expira INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS leitor_chaves (email TEXT NOT NULL, codigo TEXT NOT NULL, criado TEXT, PRIMARY KEY (email, codigo))',
  'CREATE TABLE IF NOT EXISTS redefinicoes (token TEXT PRIMARY KEY, tipo TEXT NOT NULL, alvo TEXT NOT NULL, expira INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS pedidos_excluidos (id TEXT PRIMARY KEY, dados TEXT NOT NULL, linhas TEXT, criado TEXT, excluido TEXT)',
  'CREATE INDEX IF NOT EXISTS midias_dono ON midias(dono)',
  'CREATE INDEX IF NOT EXISTS contas_status ON contas(status)'
];

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    env.__ctx = ctx;
    if (!url.pathname.startsWith('/api/')) {
      const seo = await rotaSeo(req, env, url);
      if (seo) return seo;
      // Cada subdomínio abre a sua própria página inicial:
      // livros.<dominio> cai na livraria; o resto cai em Serviços.
      const host = (url.hostname || '').toLowerCase();
      if (host.startsWith('servicos.') && url.pathname.startsWith('/livros')) {
        return Response.redirect('https://livros.solucoesomega.com.br/', 302);
      }
      if (host.startsWith('livros.') && (url.pathname === '/index.html' || url.pathname === '/index')) {
        return Response.redirect('https://servicos.solucoesomega.com.br/', 302);
      }
      // Prestadores fica numa rota própria do domínio da livraria: /prestadores
      if (host.startsWith('livros.') && (url.pathname === '/prestadores' || url.pathname === '/prestadores/')) {
        return env.ASSETS.fetch(new Request(new URL('/index.html', url), req));
      }
      if ((url.pathname === '/' || url.pathname === '') && host.startsWith('livros.')) {
        return env.ASSETS.fetch(new Request(new URL('/livros', url), req));
      }
      // Painel do Prestador: acrescenta o link "Esqueci minha senha" na tela de login.
      if (/^\/painel-prestador(\.html)?$/.test(url.pathname)) return comLinkEsqueci(await env.ASSETS.fetch(req));
      return env.ASSETS.fetch(req);
    }
    try {
      if (!env.DB) return json({ erro: 'Banco de dados ainda não ligado.', db: false }, 503);
      await garantirSchema(env);
      return await rotear(req, env, url);
    } catch (e) {
      if (e instanceof Falha) return json({ erro: e.message }, e.status);
      console.error(e && e.stack || e);
      return json({ erro: 'Erro interno. Tente novamente.' }, 500);
    }
  },
  // Cron Trigger (wrangler.toml > [triggers]): atualiza o status dos pedidos pelo rastreio.
  async scheduled(evento, env, ctx) {
    if (!env.DB) return;
    ctx.waitUntil((async () => {
      // A cada 10 minutos confere os pagamentos do Mercado Pago (o Pix não traz o comprador de volta à loja, e o aviso pode falhar).
      try { await garantirSchema(env); const r = await conferirPendentesMercadoPago(env); if (r.mudaram.length || r.erros.length) console.log('pendentes mercado pago', JSON.stringify(r)); } catch (e) { console.error('pendentes mercado pago', e && e.stack || e); }
      try { await avisarPagosPendentes(env); } catch (e) { console.error('avisos do pago', e && e.stack || e); }
      try { await cuidarNotas(env); } catch (e) { console.error('notas fiscais do site', e && e.stack || e); }
      try { await enviarNotasPendentes(env); } catch (e) { console.error('notas do depósito', e && e.stack || e); }
      if (evento.cron === CRON_PAGAMENTO) return;
      try { const r = await atualizarDeposito(env, 20); if (r.vistos) console.log('depósito', JSON.stringify(r)); } catch (e) { console.error('depósito', e && e.stack || e); }
      try { await garantirSchema(env); const r = await atualizarRastreios(env, 10); console.log('rastreio automático', JSON.stringify(r)); }
      catch (e) { console.error('rastreio automático', e && e.stack || e); }
      try { await env.DB.prepare('DELETE FROM pedidos_excluidos WHERE excluido < ?').bind(new Date(Date.now() - 60 * 864e5).toISOString()).run(); } catch (e) { console.error('limpar excluídos', e); }
      try { await conferirPendentesPagarme(env); } catch (e) { console.error('pendentes pagar.me', e && e.stack || e); }
    })());
  }
};

class Falha extends Error { constructor(msg, status) { super(msg); this.status = status || 400; } }

// ---------------------------------------------------------------- rotas
async function rotear(req, env, url) {
  const m = req.method, p = url.pathname.replace(/\/+$/, '');
  let r;
  if (p === '/api/estado') return json({ ok: true, db: true, admin: !!env.ADMIN_KEY });
  if (p === '/api/publico' && m === 'GET') return publicoTudo(env);
  if ((r = p.match(/^\/api\/midia\/([a-f0-9]{16,64})$/)) && m === 'GET') return servirMidia(env, r[1], req, url);
  if ((r = p.match(/^\/api\/arquivo\/([a-f0-9]{16,64})$/))) {
    if (m === 'GET' || m === 'HEAD') return servirArquivo(env, r[1], req, url, m === 'HEAD');
    if (m === 'PUT') return guardarArquivo(req, env, r[1], url);
    if (m === 'DELETE') return apagarArquivo(req, env, r[1]);
  }
  if (p === '/api/arquivo/novo' && m === 'POST') return novoIdDeArquivo(req, env);
  if (p === '/api/cadastro' && m === 'POST') return cadastro(req, env);
  if (p === '/api/login' && m === 'POST') return login(req, env);
  if (p === '/api/entrar-adm' && m === 'POST') return entrarAdm(req, env);
  if (p === '/api/logout' && m === 'POST') { const t = bearer(req); if (t) await env.DB.prepare('DELETE FROM sessoes WHERE token = ?').bind(await sha(t)).run(); return json({ ok: true }); }
  if (p === '/api/vale/validar' && m === 'POST') return validarVale(req, env);
  if (p === '/api/promocao' && m === 'GET') return promocaoDoSite(env);
  if (p === '/api/cupom/validar' && m === 'POST') return validarCupom(req, env);
    if ((r = p.match(/^\/api\/leitura\/([A-Za-z0-9]{10,24})$/)) && m === 'GET') return abrirLeitura(env, r[1].toUpperCase());
  if ((r = p.match(/^\/api\/baixar\/([A-Za-z0-9]{10,24})$/)) && m === 'GET') return baixarLivro(env, r[1].toUpperCase(), req, url);
  if (p === '/api/pedidos' && m === 'POST') return novoPedido(req, env);
  if (p === '/api/diagnostico' && m === 'GET') {
    // Só diz SE cada variável existe (sim/não), nunca o valor.
    const nomes = ['INFINITEPAY_HANDLE', 'INFINITEPAY_API_KEY', 'MERCADOPAGO_ACCESS_TOKEN', 'PAGARME_SECRET_KEY', 'CORREIOS_USUARIO', 'CORREIOS_SENHA_API', 'CORREIOS_CARTAO', 'CORREIOS_CEP_ORIGEM', 'RESEND_API_KEY', 'BREVO_API_KEY', 'EMAIL_REMETENTE', 'ADMIN_KEY', 'MELHOR_ENVIO_TOKEN', 'MELHOR_ENVIO_SECRET', 'FOCUS_NFE_TOKEN', 'FOCUS_NFE_TOKEN_TESTE'];
    const vars = {}; nomes.forEach((k) => { vars[k] = env[k] ? 'sim' : 'NÃO'; });
    return json({ versao: VERSAO_WORKER, banco: !!env.DB, arquivos: !!env.ASSETS, r2: !!env.R2, variaveis: vars });
  }
  if (p === '/api/pagamento/estado' && m === 'GET') { const gs = await gatewaysAtivos(env); return json({ ok: true, online: gs.length > 0, gateways: gs.length ? gs[0].formas : [], email: !!(env.RESEND_API_KEY || env.BREVO_API_KEY) }); }
  if (p === '/api/mercadopago/webhook' && m === 'POST') { await limitar(env, 'mpw:' + ip(req), 600, 600, 'Muitos avisos.'); return webhookMercadoPago(req, env, url); }
  if (p === '/api/pagarme/webhook' && m === 'POST') { await limitar(env, 'pgw:' + ip(req), 600, 600, 'Muitos avisos.'); return webhookPagarme(req, env); }
  if (p === '/api/infinitepay/webhook' && m === 'POST') return webhookInfinitePay(req, env);
  if (p === '/api/melhorenvio/webhook' && m === 'POST') return webhookMelhorEnvio(req, env);
  if ((r = p.match(/^\/api\/pedidos\/(OM[\w]{5,20})\/pagar$/)) && m === 'POST') { await limitar(env, 'pagar:' + ip(req), 20, 600, 'Muitas tentativas. Aguarde alguns minutos.'); const b = await corpo(req); return json(await pagarDeNovo(env, r[1], b.gateway)); }
  if ((r = p.match(/^\/api\/pedidos\/(OM[\w]{5,20})\/documento$/)) && m === 'GET') return pdfDoComprador(env, r[1], url);
  if (p === '/api/pedidos/situacao' && m === 'POST') return situacaoPedidos(req, env);
  if ((r = p.match(/^\/api\/pedidos\/(OM[\w]{5,20})\/cancelar$/)) && m === 'POST') return clienteCancela(req, env, r[1]);
  if ((r = p.match(/^\/api\/pedidos\/(OM[\w]{5,20})\/confirmar$/)) && m === 'POST') { await limitar(env, 'conf:' + ip(req), 30, 600, 'Muitas tentativas. Aguarde alguns minutos.'); const b = await corpo(req); return json(await confirmarRetorno(env, r[1], b)); }
  if (p === '/api/leitor/cadastro' && m === 'POST') return leitorCadastro(req, env);
  if (p === '/api/leitor/login' && m === 'POST') return leitorLogin(req, env);
  if (p === '/api/leitor/sair' && m === 'POST') { const t = bearer(req); if (t) await env.DB.prepare('DELETE FROM sessoes_leitor WHERE token = ?').bind(await sha(t)).run(); return json({ ok: true }); }
  if (p === '/api/leitor/eu' && m === 'GET') { const l = await leitorDaSessao(req, env); return json({ leitor: l, livros: await livrosDoLeitor(env, l.email) }); }
  if (p === '/api/correios/estado' && m === 'GET') return json({ ok: true, ligado: correiosLigado(env), melhorenvio: !!env.MELHOR_ENVIO_TOKEN });
  if ((r = p.match(/^\/api\/correios\/cep\/(\d{8})$/)) && m === 'GET') { await limitar(env, 'cep:' + ip(req), 60, 600, 'Muitas consultas de CEP. Tente daqui a pouco.'); const e = await enderecoDoCep(env, r[1]); return json(e ? { ok: true, endereco: e } : { ok: false, erro: 'CEP não encontrado.' }); }
  if (p === '/api/correios/frete' && m === 'POST') { await limitar(env, 'frete:' + ip(req), 40, 600, 'Muitas consultas de frete. Tente daqui a pouco.'); return correiosFrete(req, env); }
  if ((r = p.match(/^\/api\/correios\/rastro\/([A-Za-z]{2}\d{9}[A-Za-z]{2})$/)) && m === 'GET') { await limitar(env, 'rastro:' + ip(req), 30, 600, 'Muitas consultas de rastreio. Tente daqui a pouco.'); return json(await correiosRastro(env, r[1].toUpperCase())); }
  if (p === '/api/frete/opcoes' && m === 'POST') { await limitar(env, 'opcoes:' + ip(req), 80, 600, 'Muitas consultas de frete. Tente daqui a pouco.'); return freteOpcoes(req, env); }
  if ((r = p.match(/^\/api\/avaliar\/(OM[\w]{5,20})\/([a-f0-9]{24})$/))) {
    await limitar(env, 'avaliar:' + ip(req), 40, 600, 'Muitas tentativas. Aguarde alguns minutos.');
    if (m === 'GET') return telaAvaliar(env, r[1], r[2]);
    if (m === 'POST') return gravarAvaliacao(req, env, r[1], r[2]);
  }
  if (p === '/api/cartas' && m === 'POST') return novaCarta(req, env);
  if (p === '/api/avisos-estoque' && m === 'POST') return novoAvisoEstoque(req, env);
  if (p === '/api/senha/esqueci' && m === 'POST') return esqueciSenha(req, env);
  if (p === '/api/senha/redefinir' && m === 'POST') return redefinirSenha(req, env);
  if ((r = p.match(/^\/api\/senha\/token\/([a-f0-9]{64})$/)) && m === 'GET') return conferirTokenSenha(env, r[1]);

  if (p.startsWith('/api/me')) {
    const conta = await contaDaSessao(req, env);
    if (p === '/api/me' && m === 'GET') { const cd = await centroEnvio(env); return json({ conta: privado(conta), cartas: await cartasDoAutor(env, conta), centroLivros: (conta.livros || []).filter((l) => noCentro(cd, l.id)).map((l) => l.id) }); }
    if (p === '/api/me' && m === 'PUT') return salvarMinhaConta(req, env, conta);
    if (p === '/api/me/senha' && m === 'POST') return trocarSenha(req, env, conta);
    if (p === '/api/me/pedidos/buscar' && m === 'POST') return buscarMeusPedidos(req, env, conta);
    if ((r = p.match(/^\/api\/me\/pedidos\/(OM[\w]{5,20})\/etiqueta$/)) && m === 'GET') return etiquetaCorreios(env, r[1], url.searchParams.get('k') || '', conta.id);
    if ((r = p.match(/^\/api\/me\/pedidos\/(OM[\w]{5,20})\/envio$/)) && m === 'GET') return dadosEnvio(env, r[1], url.searchParams.get('k') || '', conta.id);
    if ((r = p.match(/^\/api\/me\/pedidos\/(OM[\w]{5,20})\/documento$/))) { if (m === 'POST') return salvarDocEnvio(req, env, r[1], conta.id); if (m === 'GET') { const k = url.searchParams.get('k') || ''; await envioDoPedido(env, r[1], k, conta.id); return pdfDoEnvio(env, r[1], k); } }
    if ((r = p.match(/^\/api\/me\/pedidos\/(OM[\w]{5,20})\/rastreio$/)) && m === 'POST') return informarRastreio(req, env, r[1], conta.id);
    if ((r = p.match(/^\/api\/me\/pedidos\/(OM[\w]{5,20})\/nota-deposito$/)) && m === 'POST') return salvarNotaDeposito(req, env, r[1], conta.id);
    if ((r = p.match(/^\/api\/me\/cartas\/([\w-]+)$/)) && m === 'PUT') return marcarCarta(req, env, conta, r[1]);
  }

  if (p.startsWith('/api/admin/')) {
    const adm = await exigirAdmin(req, env);
    if (p === '/api/admin/tudo' && m === 'GET') return adminTudo(env, adm);
    if (p === '/api/admin/sair' && m === 'POST') { await env.DB.prepare('DELETE FROM sessoes_adm WHERE token = ?').bind(await sha(bearer(req))).run(); return json({ ok: true }); }
    if (p === '/api/admin/administradores' && m === 'GET') return listarAdms(env, adm);
    if (p === '/api/admin/administradores' && m === 'POST') return criarAdm(req, env);
    if ((r = p.match(/^\/api\/admin\/administradores\/(adm_[a-f0-9]+)$/)) && m === 'DELETE') return excluirAdm(env, adm, r[1]);
    if ((r = p.match(/^\/api\/admin\/administradores\/(adm_[a-f0-9]+)\/senha$/)) && m === 'POST') return senhaAdm(req, env, r[1]);
    if (p === '/api/admin/importar' && m === 'POST') return importar(req, env);
    if (p === '/api/admin/contas' && m === 'POST') return adminCriarConta(req, env);
    if ((r = p.match(/^\/api\/admin\/contas\/([\w-]+)\/senha$/)) && m === 'POST') return adminNovaSenha(req, env, r[1]);
    if ((r = p.match(/^\/api\/admin\/contas\/([\w-]+)$/))) {
      if (m === 'PUT') return adminSalvarConta(req, env, r[1]);
      if (m === 'DELETE') return adminExcluirConta(env, r[1]);
    }
    if (p === '/api/admin/pedidos/excluir' && m === 'POST') return excluirPedidos(req, env);
    if ((r = p.match(/^\/api\/admin\/(pedidos|cartas)\/([\w-]+)$/))) {
      if (m === 'PUT' && r[1] === 'pedidos') { const b = await corpo(req); const d = b.item || {}; d.id = r[2];
        if (Array.isArray(d.valesGerados) && /pago|confirmad/i.test(String(d.status || ''))) {
          await ativarVales(env, d);
        }
        // Pagamento confirmado: gera as chaves de leitura dos ebooks deste pedido.
        if (/pago|confirmad/i.test(String(d.status || ''))) {
          const novas = await criarLeiturasDoPedido(env, d);
          if (novas.length) d.leituras = (d.leituras || []).concat(novas);
          if (novas.length && !d.emailEnviado) { const ok = await emailLivrosLiberados(env, d, d.leituras); if (ok) d.emailEnviado = agora(); }
        }
        // Repasse: o que está no banco vale (as marcações de "repassado" são feitas em outra tela).
        const atualRow = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(r[2]).first();
        const atualPed = atualRow ? JSON.parse(atualRow.dados) : null;
        if (!atualPed && await env.DB.prepare('SELECT 1 FROM pedidos_excluidos WHERE id = ?').bind(r[2]).first()) throw new Falha('O pedido ' + r[2] + ' foi excluído. Recarregue a página.', 409);
        // O cliente cancelou depois que esta tela do ADM foi aberta: não deixa a tela antiga desfazer o cancelamento.
        if (atualPed && atualPed.status === 'cancelado' && d.status !== 'cancelado' && atualPed.canceladoEm && atualPed.canceladoEm !== d.canceladoEm) throw new Falha('O pedido ' + r[2] + ' já foi cancelado. Recarregue a página para ver a situação atual.', 409);
        const cancela = !!atualPed && d.status === 'cancelado' && atualPed.status !== 'cancelado', reativa = !!atualPed && atualPed.status === 'cancelado' && d.status !== 'cancelado';
        const jaDevolvido = !!(atualPed && atualPed.estoqueDevolvido), telaMexeu = !!d.estoqueDevolvido !== jaDevolvido;   // telas antigas do ADM mexiam no estoque
        // Frete, envios e avaliação também são do servidor.
        if (atualPed) ['pagamentoOnline', 'pagamentosDuplicados', 'gateway', 'pagarmeId', 'pagarmeIds', 'forma', 'pagamentoReserva', 'avisosPago', 'totalServidor', 'frete', 'envios', 'avaliarToken', 'avaliadoEm', 'avaliacaoPedidaEm', 'canceladoEm', 'canceladoPor', 'canceladoMotivo', 'cancelamentoPedido', 'pagoDepoisDeCancelado', 'docEnvio', 'notasSite', 'avisouNota'].forEach((k) => { if (atualPed[k] !== undefined) d[k] = atualPed[k]; else delete d[k]; });
        if (atualPed && atualPed.repasse) d.repasse = atualPed.repasse; else delete d.repasse;
        if (atualPed) d.estoqueDevolvido = cancela ? true : reativa ? false : jaDevolvido;
        if (cancela) Object.assign(d, { canceladoEm: agora(), canceladoPor: 'equipe', canceladoMotivo: '' });
        if (reativa) ['canceladoEm', 'canceladoPor', 'canceladoMotivo', 'cancelamentoPedido', 'avisouNota'].forEach((k) => delete d[k]);
        // Rastreio automático: os dados do rastreio são do servidor. Se o status mudou sozinho depois
        // da última mudança feita no ADM, vale o status automático (a tela do ADM podia estar desatualizada).
        if (atualPed) {
          const mesmoCodigo = String(atualPed.rastreio || '') === String(d.rastreio || '');
          ['rastreioEventos', 'rastreioUltimo', 'rastreioConsultado', 'rastreioErro', 'rastreioAlerta', 'melhorEnvio', 'statusAuto'].forEach((k) => {
            if (mesmoCodigo && atualPed[k] !== undefined) d[k] = atualPed[k]; else if (!mesmoCodigo && k !== 'statusAuto') delete d[k];
          });
          if (mesmoCodigo && atualPed.statusAuto && atualPed.status === atualPed.statusAuto.status && String(atualPed.statusAuto.em) > String(d.atualizadoEm || '') && d.status !== 'cancelado') d.status = atualPed.status;
          if (d.status === 'entregue' && atualPed.status !== 'entregue') { (d.envios || []).forEach((e) => { e.status = 'entregue'; }); await pedirAvaliacao(env, d); }
        }
        if (!d.repasse && /pago|confirmad|enviad|entreg/i.test(String(d.status || ''))) { try { d.repasse = await calcularRepasse(env, d); } catch (e) { console.error('repasse', e); } }
        await env.DB.prepare('INSERT INTO pedidos (id, dados, criado) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET dados = excluded.dados').bind(r[2], JSON.stringify(d), agora()).run();
        if (cancela || reativa) { if (!telaMexeu) await estoqueDoPedido(env, d, cancela, jaDevolvido); await (cancela ? valesDoCancelamento : valesDaReativacao)(env, d); }
        // Marcado como pago à mão: os mesmos avisos do pagamento online.
        if (atualPed && d.status === 'pago' && atualPed.status === 'aguardando_pagamento') { try { const y = await avisarPago(env, r[2]); if (y) return json({ ok: true, item: y }); } catch (e) { console.error('avisos do pago', r[2], e && e.stack || e); } }
        return json({ ok: true, item: d });
      }
      if (m === 'PUT') { const b = await corpo(req); const d = b.item || {}; d.id = r[2]; await env.DB.prepare(`INSERT INTO ${r[1]} (id, dados, criado) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET dados = excluded.dados`).bind(r[2], JSON.stringify(d), agora()).run(); return json({ item: d }); }
      if (m === 'DELETE') { await env.DB.prepare(`DELETE FROM ${r[1]} WHERE id = ?`).bind(r[2]).run(); return json({ ok: true }); }
    }
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/etiqueta$/)) && m === 'GET') return etiquetaCorreios(env, r[1], url.searchParams.get('k') || '', null);
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/ebooks$/)) && m === 'POST') return json({ pedido: await reenviarEbooks(env, r[1]) });
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/etiqueta-nova$/)) && m === 'POST') return reemitirEtiqueta(req, env, r[1]);
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/deposito$/)) && m === 'POST') return pedirDeposito(req, env, r[1]);
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/nota-deposito$/)) && m === 'POST') return salvarNotaDeposito(req, env, r[1], null);
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/nota-emitir$/)) && m === 'POST') return pedirEmissao(req, env, r[1]);
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/nota-cancelar$/)) && m === 'POST') return cancelarNota(req, env, r[1]);
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/avisos$/)) && m === 'POST') { const y = await avisarPago(env, r[1], true); if (!y) throw new Falha('Os avisos só saem para pedido pago.', 409); return json({ ok: true, pedido: y }); }
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/envio$/)) && m === 'GET') return dadosEnvio(env, r[1], url.searchParams.get('k') || '', null);
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/documento$/))) { if (m === 'POST') return salvarDocEnvio(req, env, r[1], null); if (m === 'GET') { const k = url.searchParams.get('k') || ''; await envioDoPedido(env, r[1], k, null); return pdfDoEnvio(env, r[1], k); } }
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/rastreio$/)) && m === 'POST') return informarRastreio(req, env, r[1], null);
    if ((r = p.match(/^\/api\/admin\/pedidos\/(OM[\w]{5,20})\/avaliacao$/)) && m === 'POST') return adminLinkAvaliar(env, r[1]);
    if ((r = p.match(/^\/api\/admin\/avaliacoes\/([\w-]+)\/([\w-]+)$/)) && m === 'PUT') return adminAvaliacao(req, env, r[1], r[2]);
    if (p === '/api/admin/entrega-avaliacao' && m === 'GET') return json({ frete: await freteDaLoja(env), google: await googleSalvo(env), verificacao: await verificacaoGoogle(env), correios: correiosLigado(env), melhorenvio: !!env.MELHOR_ENVIO_TOKEN });
    if (p === '/api/admin/blog' && m === 'GET') return json({ artigos: await lerArtigos(env, false) });
    if (p === '/api/admin/blog' && m === 'POST') return adminSalvarArtigo(req, env, '');
    if (p === '/api/admin/blog/imagem' && m === 'POST') return adminImagemBlog(req, env);
    if (p === '/api/admin/blog/previa' && m === 'POST') return adminPreviaArtigo(req, env);
    if ((r = p.match(/^\/api\/admin\/blog\/(art_[a-f0-9]{16})$/))) { if (m === 'PUT') return adminSalvarArtigo(req, env, r[1]); if (m === 'DELETE') return adminExcluirArtigo(env, r[1]); }
    if (p === '/api/admin/cupons' && m === 'GET') return adminListarCupons(env);
    if (p === '/api/admin/cupons' && m === 'POST') return adminCriarCupom(req, env);
    if ((r = p.match(/^\/api\/admin\/cupons\/([A-Z0-9]{3,20})$/)) && m === 'PUT') return adminMudarCupom(req, env, r[1]);
    if (p === '/api/admin/vales' && m === 'GET') return adminListarVales(env);
    if (p === '/api/admin/vales' && m === 'POST') return adminCriarVale(req, env);
    if ((r = p.match(/^\/api\/admin\/vales\/([A-Z0-9-]{4,24})$/))) {
      if (m === 'PUT') return adminMudarVale(req, env, r[1]);
      if (m === 'DELETE') { await env.DB.prepare('DELETE FROM vales WHERE codigo = ?').bind(r[1]).run(); return json({ ok: true }); }
    }
    if ((r = p.match(/^\/api\/admin\/config\/([\w-]+)$/)) && m === 'PUT') return salvarConfig(req, env, r[1]);
    if (p === '/api/admin/correios/teste' && m === 'POST') return correiosTeste(env);
    if (p === '/api/admin/rastreio/atualizar' && m === 'POST') { const dep = await atualizarDeposito(env, 20), x = await atualizarRastreios(env, 10); return json(Object.assign({ ok: true }, x, { deposito: dep.vistos, erros: dep.erros.concat(x.erros) })); }
    if (p === '/api/admin/pagamento/conferir' && m === 'POST') return conferirPagamentosAgora(env);
    if (p === '/api/admin/mercadopago/teste' && m === 'POST') return mercadoPagoTeste(env);
    if (p === '/api/admin/envios' && m === 'GET') return json({ dados: await enviosSalvo(env), cepPadrao: soNum(env.CORREIOS_CEP_ORIGEM) });
    if (p === '/api/admin/deposito/teste' && m === 'POST') return testarDeposito(req, env);
    if (p === '/api/admin/nfe' && m === 'GET') return json(await nfeParaTela(env));
    if (p === '/api/admin/nfe/teste' && m === 'POST') return testarNfe(env);
    if (p === '/api/admin/envios/teste' && m === 'POST') return testarAvisosEquipe(env);
    if (p === '/api/admin/pagamento' && m === 'GET') return json({ dados: await pagamentoSalvo(env), mercadopago: temMercadoPago(env), infinitepay: temInfinitePay(env), pagarme: temPagarme(env), pagarmeTeste: pagarmeDeTeste(env), prontas: operadorasProntas(env) });
    if (p === '/api/admin/pagarme/teste' && m === 'POST') return pagarmeTeste(env);
    if (p === '/api/admin/infinitepay/teste' && m === 'POST') return infinitePayTeste(env);
    if (p === '/api/admin/repasses' && m === 'GET') return adminRepasses(env);
    if ((r = p.match(/^\/api\/admin\/repasses\/(OM[\w]{5,20})\/recalcular$/)) && m === 'POST') return adminRecalcularRepasse(env, r[1]);
    if ((r = p.match(/^\/api\/admin\/repasses\/(OM[\w]{5,20})\/([\w-]+)$/)) && m === 'PUT') return adminMarcarRepasse(req, env, r[1], r[2]);
  }
  return json({ erro: 'Rota não encontrada.' }, 404);
}

// ---------------------------------------------------------------- público
async function publicoTudo(env) {
  await resolverSlugs(env);
  const rs = await env.DB.prepare("SELECT dados FROM contas WHERE status = 'ativo'").all();
  const titulos = await titulosCategorias(env);
  const contas = rs.results.map((x) => vitrine(JSON.parse(x.dados), titulos));
  return json({ contas, banners: await banners(env), ocultos: await ocultos(env), catalogo: await catalogoSalvo(env) }, 200, { 'Cache-Control': 'no-store' });
}
async function ocultos(env) {
  const r = await env.DB.prepare("SELECT dados FROM config WHERE chave = 'ocultos'").first();
  return r ? JSON.parse(r.dados) : [];
}
async function banners(env) {
  const rs = await env.DB.prepare("SELECT chave, dados FROM config WHERE chave IN ('banners_servicos','banners_livros')").all();
  const out = { servicos: [], livros: [] };
  rs.results.forEach((x) => { out[x.chave.replace('banners_', '')] = JSON.parse(x.dados); });
  return out;
}
const CATEGORIAS_PADRAO = ['Terapia e Bem-Estar', 'Advocacia e Jurídico', 'Contabilidade e Finanças', 'Serviços Domésticos', 'Marido de Aluguel', 'Marketing e Vendas', 'Automação com IA',
  'Engenharia e Reformas', 'Gastronomia e Eventos', 'Fotografia e Conteúdo', 'Saúde e Estética', 'Educação e Cursos', 'Transporte e Logística', 'Outros Serviços'];
async function titulosCategorias(env) {
  const r = await env.DB.prepare("SELECT dados FROM config WHERE chave = 'catalogo'").first();
  let l = []; try { l = ((JSON.parse(r.dados) || {}).servicos || []).map((c) => c.title).filter(Boolean); } catch (e) { l = []; }
  return l.length ? l : CATEGORIAS_PADRAO;
}
// Categorias em que o prestador aparece. Cadastro feito pelo ADM antes de 23/12/2026 não tinha categoria e sumia
// do site: nesse caso a categoria sai das especialidades e, se nada combinar, fica em "Outros Serviços".
function categoriasPrestador(u, titulos) {
  const c = u.cadastro || {}, dadas = (c.categorias || []).filter(Boolean);
  if (dadas.length || u.tipo === 'autor') return dadas;
  const n = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  const regras = [[/\bia\b|inteligencia artificial|automac|chatbot/, /\bia\b|automac/], [/mentor|curso|\baulas?\b|professor|treinament/, /mentor|educac|curso/],
    [/terap|psicolog/, /terap/], [/advog|advoca|juridic/, /advoc|juridic/], [/contab|financ/, /contab|financ/], [/limpeza|domestic|diarista|faxin/, /domestic|limpeza/],
    [/marketing|vendas|redes sociais|trafego/, /marketing/], [/engenh|reforma|pintur|pedreir/, /engenh|reforma/], [/gastronom|buffet|confeit|eventos/, /gastronom|evento/],
    [/fotogra|filmag|video/, /fotogra/], [/estetic|saude|manicure|cabel|idosos/, /saude|estetic/], [/transport|frete|mudanca|motorista/, /transport/], [/eletric|encanad|montagem|marido/, /marido/]];
  for (const txt of [(c.especialidades || []).join(' , '), u.tipo === 'prestador' ? [c.business_name, u.nome, u.desc].join(' , ') : '']) {
    const t = n(txt); if (!t) continue;
    const out = titulos.filter((x) => (n(x) && t.includes(n(x))) || regras.some((r) => r[0].test(t) && r[1].test(n(x))));
    if (out.length) return out.slice(0, 3);
  }
  const outros = titulos.find((x) => /^outros/.test(n(x)));
  return u.tipo === 'prestador' && outros ? [outros] : [];
}
// Só o que pode aparecer no site para qualquer visitante
function vitrine(u, titulos) {
  const c = u.cadastro || {}, perfil = Object.assign({}, u.perfil || {});
  ['cpf', 'cnpj', 'email', 'rg', 'endereco', 'documento', 'documentos'].forEach((k) => delete perfil[k]);
  const autorOk = (u.tipo === 'autor' || u.tipo === 'ambos') && u.autorAprovado;
  return {
    id: u.id, nome: u.nome, tipo: u.tipo, status: u.status, autorAprovado: !!u.autorAprovado, slugAutor: u.slugAutor || '',
    whats: u.whats || '', desc: u.desc || '', perfil,
    cadastro: { businessName: c.businessName || (u.tipo === 'prestador' ? c.business_name : undefined), authorName: c.authorName, city: c.city, uf: c.uf || c.state, categorias: titulos ? categoriasPrestador(u, titulos) : c.categorias || [], especialidades: u.tipo === 'autor' ? undefined : c.especialidades, bio: c.bio, providerType: c.providerType },
    servicos: (u.servicos || []).filter((s) => s && s.ativo !== false && !s.oculto),
    // A "amostra grátis" do site é só a sinopse: o arquivo de amostra (que às vezes é o livro inteiro) não sai para o público.
    livros: autorOk ? (u.livros || []).filter((l) => l && l.ativo !== false && !l.oculto).map((l) => { const c = Object.assign({}, l); delete c.amostra; delete c.frete; const av = (u.avaliacoes || []).filter((a) => a.livroId === l.id && !a.oculta); if (av.length) { c.nota = Math.round(av.reduce((x, a) => x + a.nota, 0) / av.length * 10) / 10; c.avaliacoes = av.length; } else { delete c.nota; delete c.avaliacoes; } return c; }) : []
  };
}
function privado(u) { const c = comEstoqueLido(u); delete c.pwdHash; return c; }

// ---------------------------------------------------------------- cadastro e login
async function cadastro(req, env) {
  await limitar(env, 'cad:' + ip(req), 10, 3600, 'Muitos cadastros a partir desta conexão. Tente mais tarde.');
  const b = await corpo(req), d = b.conta || {};
  const email = String(d.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Falha('Informe um e-mail válido.');
  if (String(b.senha || '').length < 6) throw new Falha('A senha precisa ter pelo menos 6 caracteres.');
  if (await env.DB.prepare('SELECT 1 FROM contas WHERE email = ?').bind(email).first()) throw new Falha('Este e-mail já tem cadastro. Entre no Painel do Prestador ou use "Esqueci minha senha" na tela de login.', 409);
  const tipo = ['prestador', 'autor', 'ambos'].includes(d.tipo) ? d.tipo : 'prestador';
  const u = {
    id: 'p_' + rand(8), nome: texto(d.nome, 120), email, whats: texto(d.whats, 30), tipo, desc: texto(d.desc, 4000),
    status: 'pendente', autorAprovado: false, createdAt: agora(),
    cadastro: d.cadastro || {}, servicos: [], livros: [], pedidos: [], perfil: d.perfil || {}, pagamento: {}, entrega: {}
  };
  const stmts = [];
  extrairMidias(env.DB, u, u.id, stmts);
  stmts.push(env.DB.prepare('INSERT INTO contas (id, email, pwd, status, dados, criado, atualizado) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(u.id, email, await hashNovo(b.senha), u.status, JSON.stringify(u), agora(), agora()));
  await env.DB.batch(stmts);
  try { await emailBoasVindasConta(env, u); } catch (e) { console.error('boas-vindas', e); }
  return json({ conta: u }, 201);
}

async function login(req, env) {
  const b = await corpo(req), email = String(b.email || '').trim().toLowerCase();
  await limitar(env, 'login:' + email, 5, 30, 'Muitas tentativas. Aguarde 30 segundos e tente de novo.', true);
  const row = await env.DB.prepare('SELECT id, pwd, dados FROM contas WHERE email = ?').bind(email).first();
  if (!row || !(await conferirSenha(env, row, String(b.senha || '')))) throw new Falha('E-mail ou senha incorretos.', 401);
  await env.DB.prepare('DELETE FROM tentativas WHERE chave = ?').bind('login:' + email).run();
  const u = JSON.parse(row.dados);
  if (u.status === 'pendente') throw new Falha('Seu cadastro ainda está em análise pela equipe. Tente entrar novamente depois da aprovação.', 403);
  if (u.status === 'recusado') throw new Falha('Seu cadastro não foi aprovado. Fale com o suporte.', 403);
  if (u.status === 'bloqueado') throw new Falha('Seu acesso está bloqueado. Fale com o suporte.', 403);
  const token = rand(32);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessoes WHERE expira < ?').bind(Date.now()),
    env.DB.prepare('INSERT INTO sessoes (token, conta_id, expira) VALUES (?, ?, ?)').bind(await sha(token), u.id, Date.now() + SESSAO_DIAS * 864e5)
  ]);
  return json({ token, conta: privado(u), cartas: await cartasDoAutor(env, u) });
}

// Busca do painel do autor por e-mail ou CPF completos do comprador. Devolve só os números dos pedidos que
// têm livro deste autor: os dados pessoais do cliente não saem daqui.
async function buscarMeusPedidos(req, env, conta) {
  await limitar(env, 'busca:' + conta.id, 60, 600, 'Muitas buscas. Aguarde alguns minutos.');
  const b = await corpo(req), email = limpaEmail(b.email), cpf = soNum(b.cpf);
  if (!email && cpf.length !== 11) throw new Falha('Informe o e-mail ou o CPF completo.');
  const rs = await env.DB.prepare('SELECT dados FROM pedidos WHERE instr(dados, ?) > 0').bind('"autorId":"' + conta.id + '"').all();
  const ids = rs.results.map((x) => JSON.parse(x.dados)).filter((p) => (p.itens || []).some((i) => i && String(i.autorId) === String(conta.id)) && p.cliente &&
    (email ? limpaEmail(p.cliente.email) === email || limpaEmail(p.leitorEmail) === email : soNum(p.cliente.cpf) === cpf)).map((p) => p.id);
  return json({ pedidos: ids });
}
async function contaDaSessao(req, env) {
  const t = bearer(req); if (!t) throw new Falha('Faça login novamente.', 401);
  const s = await env.DB.prepare('SELECT conta_id, expira FROM sessoes WHERE token = ?').bind(await sha(t)).first();
  if (!s || s.expira < Date.now()) throw new Falha('Sua sessão expirou. Faça login novamente.', 401);
  const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(s.conta_id).first();
  if (!row) throw new Falha('Conta não encontrada.', 401);
  const u = JSON.parse(row.dados);
  if (u.status !== 'ativo') throw new Falha('Seu acesso não está ativo. Fale com o suporte.', 403);
  return u;
}

async function salvarMinhaConta(req, env, atual) {
  const b = await corpo(req), d = b.conta || {};
  // Campos que só a equipe (ou o próprio sistema) altera
  ['id', 'email', 'status', 'autorAprovado', 'createdAt', 'tipo', 'pwdHash'].forEach((k) => { d[k] = atual[k]; });
  // Comissão é só da equipe; a chave Pix o autor pode mudar (e fica a que já existia se o painel não mandar).
  const repAtual = atual.repasse || {};
  d.repasse = Object.assign({}, repAtual, d.repasse && typeof d.repasse === 'object' ? { pix: texto(d.repasse.pix, 140), titular: texto(d.repasse.titular, 120) } : {});
  if (repAtual.comissao != null) d.repasse.comissao = repAtual.comissao; else delete d.repasse.comissao;
  delete d.pwdHash;
  d.avaliacoes = atual.avaliacoes || [];   // quem escreve é o comprador
  d.cadastro = atual.cadastro || {};       // categorias e dados do cadastro só mudam no ADM: um painel aberto há horas não pode desfazer a edição
  mesclarEstoque(atual, d);
  d.pedidos = mesclarPedidos(atual.pedidos, d.pedidos, true); estoqueDasLinhas(atual.pedidos, d);
  return json({ conta: comEstoqueLido(await gravarConta(env, d)) });
}

async function trocarSenha(req, env, conta) {
  const b = await corpo(req);
  const row = await env.DB.prepare('SELECT id, pwd FROM contas WHERE id = ?').bind(conta.id).first();
  if (!(await conferirSenha(env, row, String(b.atual || '')))) throw new Falha('Senha atual incorreta.', 400);
  if (String(b.nova || '').length < 6) throw new Falha('A nova senha precisa ter pelo menos 6 caracteres.');
  await env.DB.prepare('UPDATE contas SET pwd = ? WHERE id = ?').bind(await hashNovo(b.nova), conta.id).run();
  return json({ ok: true });
}

// ---------------------------------------------------------------- recuperação de senha
// tipo 'conta' = autor/prestador (tabela contas); tipo 'leitor' = quem compra livros (tabela leitores).
async function esqueciSenha(req, env) {
  const b = await corpo(req), email = limpaEmail(b.email), tipo = b.tipo === 'leitor' ? 'leitor' : 'conta';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Falha('Informe um e-mail válido.');
  const semEmail = !(env.RESEND_API_KEY || env.BREVO_API_KEY);
  const msg = 'Se este e-mail tiver cadastro, enviamos agora um link para criar uma nova senha. Ele vale por 1 hora. Confira também a caixa de spam.';
  if (semEmail) return json({ ok: false, semEmail: true, mensagem: 'O envio de e-mails do site ainda não está ligado. Fale com o suporte da Soluções Omega para redefinir a sua senha.' });
  await limitar(env, 'esq-ip:' + ip(req), 10, 3600, 'Muitos pedidos a partir desta conexão. Tente daqui a uma hora.');
  const chaveEmail = 'esq:' + tipo + ':' + email;
  await verLimite(env, chaveEmail, 3, 'Já enviamos o link algumas vezes. Confira a caixa de spam ou tente daqui a uma hora.');
  const row = tipo === 'conta'
    ? await env.DB.prepare('SELECT email, dados FROM contas WHERE email = ?').bind(email).first()
    : await env.DB.prepare('SELECT email, dados FROM leitores WHERE email = ?').bind(email).first();
  if (!row) return json({ ok: true, mensagem: msg });
  const token = rand(32);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM redefinicoes WHERE expira < ? OR (tipo = ? AND alvo = ?)').bind(Date.now(), tipo, email),
    env.DB.prepare('INSERT INTO redefinicoes (token, tipo, alvo, expira) VALUES (?, ?, ?, ?)').bind(await sha(token), tipo, email, Date.now() + 3600e3)
  ]);
  let nome = ''; try { nome = String(JSON.parse(row.dados || '{}').nome || '').split(' ')[0]; } catch (e) {}
  const link = siteLivros(env) + '/redefinir-senha.html?t=' + token;
  const enviado = await emailRecuperarSenha(env, email, nome, tipo, link);
  if (enviado) await limitar(env, chaveEmail, 1000, 3600, '');
  return json({ ok: true, mensagem: msg });
}
async function lerTokenSenha(env, token) {
  const t = String(token || '');
  if (!/^[a-f0-9]{64}$/.test(t)) return null;
  const row = await env.DB.prepare('SELECT token, tipo, alvo, expira FROM redefinicoes WHERE token = ?').bind(await sha(t)).first();
  return row && row.expira > Date.now() ? row : null;
}
async function conferirTokenSenha(env, token) {
  const row = await lerTokenSenha(env, token);
  if (!row) return json({ ok: false, erro: 'Este link expirou ou já foi usado. Peça um novo.' });
  const e = row.alvo, i = e.indexOf('@');
  return json({ ok: true, tipo: row.tipo, email: e.slice(0, Math.min(2, i)) + '•••' + e.slice(i) });
}
async function redefinirSenha(req, env) {
  await limitar(env, 'redef:' + ip(req), 20, 3600, 'Muitas tentativas. Tente daqui a uma hora.');
  const b = await corpo(req), nova = String(b.nova || '');
  const row = await lerTokenSenha(env, b.token);
  if (!row) throw new Falha('Este link expirou ou já foi usado. Peça um novo.', 400);
  if (nova.length < 6) throw new Falha('A nova senha precisa ter pelo menos 6 caracteres.');
  const hash = await hashNovo(nova), email = row.alvo;
  const stmts = [env.DB.prepare('DELETE FROM redefinicoes WHERE tipo = ? AND alvo = ?').bind(row.tipo, email)];
  if (row.tipo === 'conta') {
    const c = await env.DB.prepare('SELECT id FROM contas WHERE email = ?').bind(email).first();
    if (!c) throw new Falha('Cadastro não encontrado.', 404);
    stmts.push(env.DB.prepare('UPDATE contas SET pwd = ? WHERE id = ?').bind(hash, c.id));
    stmts.push(env.DB.prepare('DELETE FROM sessoes WHERE conta_id = ?').bind(c.id));
    stmts.push(env.DB.prepare('DELETE FROM tentativas WHERE chave = ?').bind('login:' + email));
  } else {
    stmts.push(env.DB.prepare('UPDATE leitores SET pwd = ? WHERE email = ?').bind(hash, email));
    stmts.push(env.DB.prepare('DELETE FROM sessoes_leitor WHERE email = ?').bind(email));
    stmts.push(env.DB.prepare('DELETE FROM tentativas WHERE chave = ?').bind('llog:' + email));
  }
  await env.DB.batch(stmts);
  return json({ ok: true, tipo: row.tipo });
}
// Painel ADM: define uma senha nova para um autor/prestador (ou gera uma, se vier vazia).
async function adminNovaSenha(req, env, id) {
  const b = await corpo(req);
  const row = await env.DB.prepare('SELECT id, email FROM contas WHERE id = ?').bind(id).first();
  if (!row) throw new Falha('Conta não encontrada.', 404);
  const senha = String(b.senha || '').trim() || ('om' + rand(4));
  if (senha.length < 6) throw new Falha('A senha precisa ter pelo menos 6 caracteres.');
  await env.DB.batch([
    env.DB.prepare('UPDATE contas SET pwd = ? WHERE id = ?').bind(await hashNovo(senha), id),
    env.DB.prepare('DELETE FROM sessoes WHERE conta_id = ?').bind(id),
    env.DB.prepare('DELETE FROM tentativas WHERE chave = ?').bind('login:' + row.email)
  ]);
  return json({ ok: true, senha, email: row.email });
}
// Ajudas injetadas na página do Painel do Prestador (que não fica nesta pasta): botão de olho e link "Esqueci minha senha".
function olhoSenhas() {
  var OLHO = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  function olho(p) {
    if (p.getAttribute('data-olho')) return;
    p.setAttribute('data-olho', '1');
    var w = document.createElement('span');
    w.style.cssText = 'position:relative;display:block;width:100%';
    p.parentNode.insertBefore(w, p); w.appendChild(p);
    p.style.paddingRight = '46px';
    var b = document.createElement('button');
    b.type = 'button'; b.innerHTML = OLHO;
    b.setAttribute('aria-label', 'Mostrar senha'); b.title = 'Mostrar senha';
    b.style.cssText = 'position:absolute;right:6px;top:50%;transform:translateY(-50%);border:0;background:none;cursor:pointer;padding:6px;color:#66758c;line-height:0';
    b.onclick = function () {
      var mostra = p.type === 'password';
      p.type = mostra ? 'text' : 'password';
      b.setAttribute('aria-label', mostra ? 'Ocultar senha' : 'Mostrar senha');
      b.title = b.getAttribute('aria-label');
      b.style.color = mostra ? '#0f3a66' : '#66758c';
    };
    w.appendChild(b);
  }
  document.querySelectorAll('input[type=password]').forEach(olho);
}

function linkEsqueci() {
  var p = document.getElementById('l-pwd'); if (!p || document.getElementById('om-esqueci')) return;
  var c = p.closest('.field') || p.parentNode; var d = document.createElement('p'); d.id = 'om-esqueci';
  d.style.cssText = 'margin:-4px 0 14px;text-align:right;font-size:13px';
  d.innerHTML = '<a href="/redefinir-senha.html?tipo=conta" style="color:#0f3a66;font-weight:600">Esqueci minha senha</a>';
  c.parentNode.insertBefore(d, c.nextSibling);
}
const SCRIPT_ESQUECI = '<script>' + olhoSenhas.toString() + ';' + linkEsqueci.toString() + ';olhoSenhas();linkEsqueci();</script>';
function comLinkEsqueci(res) {
  if (!res.ok || !/text\/html/i.test(res.headers.get('Content-Type') || '')) return res;
  return new HTMLRewriter().on('body', { element(el) { el.append(SCRIPT_ESQUECI, { html: true }); } }).transform(res);
}

// ---------------------------------------------------------------- contas (gravação comum)
async function gravarConta(env, u) {
  delete u.pwdHash;
  const stmts = [];
  extrairMidias(env.DB, u, u.id, stmts);
  stmts.push(env.DB.prepare('UPDATE contas SET dados = ?, status = ?, atualizado = ? WHERE id = ?').bind(JSON.stringify(u), u.status || 'pendente', agora(), u.id));
  await env.DB.batch(stmts);
  await limparOrfas(env, u.id, u);
  return u;
}

// ---------------------------------------------------------------- pedidos e cartas (público)
async function novoPedido(req, env) {
  await limitar(env, 'ped:' + ip(req), 30, 3600, 'Muitos pedidos a partir desta conexão. Tente mais tarde.');
  const b = await corpo(req), p = b.pedido || {};
  if (!Array.isArray(p.itens) || !p.itens.length || p.itens.length > 50) throw new Falha('Pedido sem itens.');
  if (!p.cliente || !p.cliente.nome) throw new Falha('Informe seus dados.');
  let id = /^OM\d{5,12}$/.test(p.id || '') ? p.id : 'OM' + String(Date.now()).slice(-7);
  if (await env.DB.prepare('SELECT 1 FROM pedidos WHERE id = ?').bind(id).first()) id = id + rand(2).toUpperCase();
  p.id = id; p.status = 'aguardando_pagamento'; p.criadoEm = agora();
  // Leitor logado: o pedido fica na conta dele (é por esse e-mail que os e-books aparecem em "Meus livros").
  if (b.leitorToken) {
    const lt = await leitorPorToken(env, b.leitorToken);
    if (lt) { p.leitorEmail = lt.email; p.cliente.email = lt.email; }
  }
  await conferirEstoque(env, p);
  const temDigital = p.itens.some((i) => i && i.tipo !== 'vale' && (i.formato === 'ebook' || i.formato === 'audio'));
  const gateways = await gatewaysAtivos(env);
  if (temDigital && !p.leitorEmail && gateways.length) throw new Falha('Entre ou crie sua conta de leitor para comprar e-books: é nela que o livro fica guardado.', 401);

  // Entrega: o servidor refaz a conta do frete com as regras da loja, do autor e do livro. Também antes do vale.
  await fecharFrete(env, p);
  p.avaliarToken = rand(12); delete p.avaliadoEm; delete p.avaliacaoPedidaEm;

  // Cupom de desconto: o servidor confere as regras e calcula o desconto com os preços do banco.
  // Vem antes do vale: se o cupom não valer mais, o pedido para aqui e nenhum saldo de vale é gasto.
  p.cupom = p.cupom && p.cupom.codigo ? await cupomDoPedido(env, p) : null;

  // Vale presente usado como pagamento: o servidor confere e abate, nunca confia no valor que veio da tela.
  if (p.vale && p.vale.codigo) {
    const usado = await abaterVale(env, String(p.vale.codigo).toUpperCase(), p.vale.valor, id);
    p.vale = usado > 0 ? { codigo: String(p.vale.codigo).toUpperCase(), valor: usado } : null;
  }

  // Compra de vale presente: nasce pendente e só é liberado quando o pagamento for confirmado no painel.
  const compraDeVale = p.itens.filter((i) => i && i.tipo === 'vale');
  if (compraDeVale.length) {
    p.valesGerados = [];
    for (const i of compraDeVale) {
      const valor = Math.round((Number(i.preco) || 0) * 100) / 100;
      if (!(valor >= 10) || valor > 200) continue;   // o cliente so pode comprar vale de R$ 10 a R$ 200
      const txt = (x, n) => String(x == null ? '' : x).trim().slice(0, n);
      for (let n = Math.max(1, Math.min(20, parseInt(i.qty, 10) || 1)); n > 0; n--) {
      const v2 = {
        codigo: novoCodigoVale(), valor: valor, saldo: valor,
        status: 'pendente', origem: 'compra', pedido: id, criado: agora(),
        validade: '', de: txt(p.cliente.nome, 80), para: txt(i.para, 80),
        email: txt(i.email, 120), mensagem: txt(i.mensagem, 300), nota: '', usos: []
      };
      await gravarVale(env, v2);
      p.valesGerados.push(v2.codigo);
      }
    }
  }

  await env.DB.prepare('INSERT INTO pedidos (id, dados, criado) VALUES (?, ?, ?)').bind(id, JSON.stringify(p), agora()).run();
  // Avisa cada autor parceiro e baixa o estoque dos livros físicos
  const porAutor = {};
  p.itens.forEach((i) => { if (i && i.autorId && i.tipo !== 'vale') (porAutor[i.autorId] = porAutor[i.autorId] || []).push(i); });
  for (const autorId of Object.keys(porAutor)) {
    const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(autorId).first();
    if (!row) continue;
    const u = JSON.parse(row.dados); u.pedidos = u.pedidos || [];
    porAutor[autorId].forEach((i) => {
      const qty = Math.max(1, Math.min(999, parseInt(i.qty, 10) || 1));
      u.pedidos.push({ id: id + '-' + i.livroId, pedidoId: id, cliente: p.cliente.nome, contato: p.cliente.whats, item: qty + '× ' + i.titulo, valor: centavos(Number(i.preco || 0) * qty * fatorCupomAutor(p, i.autorId, i.livroId)), status: 'novo', qty, formato: i.formato || (((u.livros || []).find((x) => x.id === i.livroId) || {}).formato) || 'fisico', data: p.data, pagamento: p.pagamento, entrega: p.entrega, envio: ehFisico(i) ? resumoEnvio(envioDoLivro(p, autorId, i.livroId)) : null });
      const l = (u.livros || []).find((x) => x.id === i.livroId);
      if (usaEstoque(i.formato || (l && l.formato) || 'fisico', l)) l.estoque = Math.max(0, l.estoque - qty);
    });
    await env.DB.prepare('UPDATE contas SET dados = ?, atualizado = ? WHERE id = ?').bind(JSON.stringify(u), agora(), autorId).run();
  }
  // Pagamento online: cria a cobrança na operadora escolhida no ADM, com o total conferido no servidor.
  let checkoutUrl = '';
  if (gateways.length) {
    p.forma = FORMAS_PG[p.gateway] ? p.gateway : '';   // o comprador escolhe Pix, cartão ou boleto; a operadora é do ADM
    if (p.forma) p.pagamento = FORMAS_PG[p.forma];
    try { checkoutUrl = await abrirPagamento(env, p, gateways); }
    catch (e) { p.pagamentoErro = String(e && e.message || e).slice(0, 600); }
    await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), id).run();
  }
  return json({ pedido: p, checkoutUrl }, 201);
}
// Cria (ou reaproveita) o link de pagamento do pedido em um gateway. Quem chama grava o pedido.
async function abrirCobranca(env, p, gw) {
  const at = p.pagamentoOnline || {}, links = Object.assign({}, at.links || (at.link ? { [at.gateway || 'infinitepay']: at.link } : {}));
  p.gateway = gw;
  const k = gw + (p.forma ? ':' + p.forma : '');   // um link para cada forma de pagamento
  // Cobrança que falhou ou foi cancelada na Pagar.me não abre mais: faz outra.
  if (gw === 'pagarme' && links[k]) { try { const o = await lerPedidoPagarme(env, (p.pagarmeIds || {})[k] || p.pagarmeId); if (!o || /^(failed|canceled)$/.test(o.status)) delete links[k]; } catch (e) { console.error('pagar.me link', e && e.message || e); } }
  if (!links[k]) {
    // Já existe outro link deste pedido: o valor tem que ser o mesmo, ainda que o preço do livro tenha mudado.
    const tot = Object.keys(links).length && p.totalServidor ? { ok: true, total: p.totalServidor } : await totalDoServidor(env, p);
    p.totalServidor = tot.total; if (tot.aviso) p.avisoTotal = tot.aviso;
    if (!tot.ok) throw new Error(tot.aviso || 'Não foi possível conferir o total do pedido.');
    if (tot.total < 1) throw new Error('Total abaixo de R$ 1,00: não é possível cobrar online.');
    links[k] = gw === 'mercadopago' ? await criarLinkMercadoPago(env, p, tot.total) : gw === 'pagarme' ? await criarLinkPagarme(env, p, tot.total) : await criarLinkInfinitePay(env, p, tot.total);
  }
  p.pagamentoOnline = { gateway: gw, link: links[k], links, criado: at.criado || agora() }; delete p.pagamentoErro;
  return links[k];
}
// "Tentar pagar de novo": abre (ou refaz) o link de um pedido que ainda não foi pago (tudo dentro do site).
async function pagarDeNovo(env, id, forma) {
  const gateways = await gatewaysAtivos(env);
  if (!gateways.length) return { ok: false, erro: 'O pagamento online ainda não está ligado.' };
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first();
  if (!row) return { ok: false, erro: 'Pedido não encontrado.' };
  const p = JSON.parse(row.dados);
  if (p.status !== 'aguardando_pagamento') return { ok: false, erro: 'Este pedido não está aguardando pagamento (situação: ' + p.status + ').' };
  // Só grava se o pedido não mudou enquanto o link era criado (o pagamento pode ter chegado nesse meio tempo).
  const salvar = () => env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ? AND dados = ?').bind(JSON.stringify(p), id, row.dados).run();
  try {
    if (p.frete && p.frete.modo === 'correios' && p.entrega && p.frete.valorConferido == null && correiosLigado(env)) {
      const r = await (await correiosFrete(new Request('https://x/', { method: 'POST', body: JSON.stringify({ cep: p.entrega.cep, itens: p.itens }) }), env)).json();
      const o = (r.opcoes || []).find((x) => x.ok && x.codigo === String(p.frete.codigo || ''));
      if (o) { p.frete.valorConferido = o.valor; p.frete.prazo = o.prazo; delete p.frete.semConferencia; }
    }
    if (FORMAS_PG[forma]) { p.forma = forma; p.pagamento = FORMAS_PG[forma]; }
    const link = await abrirPagamento(env, p, gateways);
    await salvar();
    return { ok: true, checkoutUrl: link };
  } catch (e) {
    p.pagamentoErro = String(e && e.message || e).slice(0, 600);
    try { await salvar(); } catch (x) {}
    // O motivo técnico fica no pedido, para o ADM. O comprador não vê o nome da operadora.
    return { ok: false, erro: /mercado ?pago|pagar\.?me|infinite/i.test(p.pagamentoErro) ? '' : p.pagamentoErro };
  }
}

// ---------------------------------------------------------------- etiqueta, ficha de envio e nota fiscal
// A ficha junta os dados para a nota ou para a DC-e (declaração de conteúdo eletrônica, obrigatória nos Correios desde
// 06/04/2026 para quem envia sem NF-e). Ela não é documento fiscal: a nota ou a DC-e emitida é anexada depois.
async function envioDoPedido(env, id, k, autorId) {
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(), p = row && JSON.parse(row.dados);
  if (!p) throw new Falha('Pedido não encontrado.', 404);
  const e = (p.envios || []).find((x) => x.k === k && (autorId === null || x.autorId === String(autorId)));
  // Pedido antigo, sem divisão por envio: a equipe usa o pedido inteiro.
  if (!e && (autorId !== null || (p.envios || []).length || k)) throw new Falha('Envio não encontrado.', 404);
  if (!['pago', 'enviado', 'entregue'].includes(p.status) && autorId !== null) throw new Falha('Os dados de envio ficam disponíveis depois do pagamento.', 409);
  if (e && e.modo === 'retirada') throw new Falha('Este pedido é para retirada no local.', 409);
  return { p, e, bruto: row.dados };
}
async function dadosEnvio(env, id, k, autorId) { const d = await montarEnvio(env, id, k, autorId); if (autorId !== null) delete d.remetente.centro; return json(d); }
async function montarEnvio(env, id, k, autorId) {
  const { p, e } = await envioDoPedido(env, id, k, autorId), contas = {}, itens = [], donos = new Set();
  const centro = doCentro(await centroEnvio(env), p, e), juntos = e && (centro && autorId === null ? mesmoPacote(centro, p, e) : [e]);
  for (const i of (p.itens || []).filter(ehFisico)) {
    if (e && !juntos.some((x) => String(i.autorId) === x.autorId && x.livros.includes(i.livroId))) continue;
    if (!(i.autorId in contas)) { const r = i.autorId && await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(i.autorId).first(); contas[i.autorId] = r ? JSON.parse(r.dados) : null; }
    const u = contas[i.autorId], l = ((u && u.livros) || []).find((x) => x.id === i.livroId) || {}, f = l.formatos && l.formatos.fisico;
    itens.push({ titulo: texto(l.titulo || i.titulo, 160), isbn: texto(l.isbn, 20), qtd: qtdItem(i), valor: centavos(Number(i.preco) || (f && Number(f.preco)) || Number(l.preco) || 0), peso: Number(l.peso) > 0 ? Number(l.peso) : null });
    donos.add(i.autorId);
  }
  const u = donos.size === 1 ? contas[[...donos][0]] || {} : {}, c = u.cadastro || {}, r = (u.entrega && u.entrega.remetente) || {}, ent = p.entrega || {};
  const remetente = centro ? { nome: centro.nome, doc: centro.doc, endereco: centro.rua + ', ' + centro.num + ' - ' + centro.bairro, cidade: centro.cidade, uf: centro.uf, cep: centro.cep, centro } : { nome: r.nome || u.nome || '', doc: soNum(r.doc || c.cnpj || c.cpf), endereco: r.endereco || c.endereco || '', cidade: r.cidade || c.city || '', uf: r.uf || c.state || c.uf || '', cep: soNum((u.entrega && u.entrega.cep) || '') };
  const destinatario = { nome: p.cliente.nome, doc: soNum(p.cliente.cpf), whats: p.cliente.whats || '', rua: ent.rua || '', num: ent.num || '', comp: ent.comp || '', bairro: ent.bairro || '', cidade: ent.cidade || '', uf: ent.uf || '', cep: soNum(ent.cep) };
  // Para a nota do pedido que está no depósito. O autor recebe só o que precisa para emitir e acompanhar.
  const dep = e && e.deposito && e.deposito.numero ? e.deposito : null, grupo = e && ((p.frete && p.frete.grupos) || []).find((g) => g.k === e.k.split('~')[0]), cp = p.cupom;
  const desconto = cp && cp.base > 0 ? centavos((p.itens || []).filter((i) => ehFisico(i) && juntos && juntos.some((x) => String(i.autorId) === x.autorId && x.livros.includes(i.livroId)) && noAlvo(cp.alvo, i.autorId, i.livroId)).reduce((a, i) => a + (Number(i.preco) || 0) * qtdItem(i) * cp.desconto / cp.base, 0)) : 0;
  return { pedido: p.id, prepostagem: (e && e.prepostagem && e.prepostagem.codigo) || '', etiquetaCancelada: etiquetaMorta(e), postarAte: e && e.status === 'pendente' ? prazoEtiqueta(e) : '',
    deposito: dep && Object.assign(autorId === null ? Object.assign({}, dep) : { numero: dep.numero, sit: dep.sit, nota: dep.nota, emissao: dep.emissao && { ok: dep.emissao.ok, numero: dep.emissao.numero } }, { situacao: LOG_SIT[dep.sit] || '' }), centro: !!centro, espera: esperaDeposito(centro, p, e), notaSite: !!e && (notaDoSite(e) || (esperaDeposito(centro, p, e) && await nfeAutomatica(env, centro))), varios: !!centro && !!e && variosAutores(p, e, centro), frete: grupo ? Number(grupo.valor) || 0 : 0, desconto, data: p.data || '', status: p.status, forma: (e && e.nome) || (p.frete && p.frete.nome) || '', rastreio: (e ? e.rastreio : p.rastreio) || '', remetente, destinatario, itens, total: centavos(itens.reduce((a, i) => a + i.valor * i.qtd, 0)), doc: (e ? e.doc : p.docEnvio) || null };
}
// Chave de 44 números: o último é um dígito verificador (módulo 11), então erro de digitação é percebido.
function chaveFiscalOk(c) { if (!/^\d{44}$/.test(c)) return false; let s = 0; for (let i = 42, w = 2; i >= 0; i--, w = w === 9 ? 2 : w + 1) s += +c[i] * w; const r = s % 11; return +c[43] === (r < 2 ? 0 : 11 - r); }
// PDF que veio da tela: devolve o conteúdo em base64, já conferido.
function lerPdf(v) {
  const pdf = String(v || ''); if (!pdf) return '';
  const m = /^data:application\/pdf;base64,([A-Za-z0-9+/=]+)$/.exec(pdf); if (!m) throw new Falha('Envie o documento em PDF.');
  if (m[1].length > 1600000) throw new Falha('O PDF passa de 1 MB. Reduza o arquivo e envie de novo.', 413);
  if (!atob(m[1].slice(0, 12)).startsWith('%PDF-')) throw new Falha('Este arquivo não é um PDF válido.');
  return m[1];
}
async function emailDocComprador(env, p, e, doc) {
  const para = (p.cliente && p.cliente.email) || p.leitorEmail; if (!para) return false;
  const nfe = doc.tipo !== 'dce', nome = nfe ? 'Nota fiscal' : 'Declaração de conteúdo', temLink = !!p.avaliarToken, link = siteLivros(env) + '/api/pedidos/' + p.id + '/documento?n=' + (e ? p.envios.indexOf(e) : 0) + '&t=' + encodeURIComponent(p.avaliarToken || '');
  const nota = (e && e.deposito && e.deposito.nota) || {}, xml = temLink && nfe && !!doc.chave && nota.chave === doc.chave, pdf = temLink && doc.pdf, outra = doc.avisado && !doc.avisado.startsWith(doc.chave);
  return enviarEmail(env, para, nome + ' do pedido ' + p.id, emailPadrao(env, nome + ' do seu pedido', '<p>' + nome + ' do pedido ' + escHtml(p.id) + '.' + (outra ? ' Ela substitui a que você recebeu antes.' : '') + '</p>' + (doc.chave ? '<p>Chave de acesso: <strong>' + doc.chave + '</strong></p>' : '') +
    (nfe && doc.chave && !pdf ? '<p>Para ver a nota, consulte esta chave no portal nacional, em www.nfe.fazenda.gov.br.</p>' : '') + (xml && pdf ? '<p>Guarde também o <a href="' + escHtml(link + '&xml=1') + '">arquivo XML da nota</a>.</p>' : ''),
    pdf ? { texto: 'Baixar PDF', link } : xml ? { texto: 'Baixar o arquivo da nota (XML)', link: link + '&xml=1' } : { texto: 'Abrir a loja', link: siteLivros(env) + '/livros.html' }));
}
async function salvarDocEnvio(req, env, id, autorId) {
  const b = await corpo(req), k = String(b.envio || ''), tipo = b.tipo === 'dce' ? 'dce' : 'nfe', chave = soNum(b.chave), bin = lerPdf(b.pdf);
  if (chave && !chaveFiscalOk(chave)) throw new Falha('A chave precisa ter 44 números e algum deles não confere. Copie de novo do documento.');
  await envioDoPedido(env, id, k, autorId);
  for (let t = 0; t < 5; t++) {
    const { p, e, bruto } = await envioDoPedido(env, id, k, autorId), antes = (e ? e.doc : p.docEnvio) || null;
    if (!chave && !bin && !(antes && antes.pdf)) throw new Falha('Informe a chave ou anexe o PDF.');
    const doc = { tipo, chave, pdf: !!bin || !!(antes && antes.pdf), em: agora() }; if (e) e.doc = doc; else p.docEnvio = doc;
    if (bin) await env.DB.prepare('INSERT INTO docs_envio (id, pdf, criado) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET pdf = excluded.pdf').bind(id + '|' + k, bin, agora()).run();
    const g = await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ? AND dados = ?').bind(JSON.stringify(p), id, bruto).run();
    if (g.meta && g.meta.changes === 0) continue;
    let avisado = false; if (b.avisar) try { avisado = !!(await emailDocComprador(env, p, e, doc)); } catch (x) { console.error('email documento', x); }
    // Envio já registrado nos Correios: manda a chave para eles também.
    let correios = '';
    if (chave && e && e.prepostagem && e.prepostagem.codigo) {
      try { const q = await correiosEnviar(env, 'PATCH', '/prepostagem/v1/prepostagens/dce', { codigoObjeto: e.prepostagem.codigo, chaveNFe: chave }); correios = q.ok ? 'ok' : correiosMsg(q.d, 'erro ' + q.status); }
      catch (x) { correios = String(x && x.message || x); }
    }
    return json({ ok: true, doc, avisado, correios });
  }
  throw new Falha('Não consegui salvar agora. Tente de novo.', 409);
}
async function pdfDoEnvio(env, id, k) {
  const r = await env.DB.prepare('SELECT pdf FROM docs_envio WHERE id = ?').bind(id + '|' + k).first(); if (!r) throw new Falha('Documento não encontrado.', 404);
  const s = atob(r.pdf), a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
  return new Response(a, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="documento-' + id + '.pdf"', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
}
async function pdfDoComprador(env, id, url) {
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(), p = row && JSON.parse(row.dados), t = url.searchParams.get('t') || '';
  if (!p || !p.avaliarToken || t !== p.avaliarToken) throw new Falha('Link inválido.', 404);
  const e = (p.envios || [])[parseInt(url.searchParams.get('n'), 10) || 0]; if (!url.searchParams.get('xml')) return pdfDoEnvio(env, id, e ? e.k : '');
  const d = e && e.deposito, x = d && d.numero && d.nota ? await env.DB.prepare('SELECT pdf FROM docs_envio WHERE id = ?').bind(id + '|xml|' + d.numero).first() : null; if (!x) throw new Falha('Documento não encontrado.', 404);
  return new Response(x.pdf, { headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Disposition': 'attachment; filename="NFe' + d.nota.chave + '.xml"', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
}

// ---------------------------------------------------------------- cancelamento e estoque
// O livro sai do estoque quando o pedido é feito e volta quando o pedido é cancelado (pelo cliente, pela equipe ou
// por reembolso). Cada linha do autor guarda "estoqueDevolvido": o mesmo livro nunca volta duas vezes.
const qtdItem = (i) => Math.max(1, Math.min(999, parseInt(i.qty, 10) || 1));
function usaEstoque(formato, l) { return !!l && typeof l.estoque === 'number' && (formato ? formato === 'fisico' : l.formato !== 'ebook'); }
async function estoqueDoPedido(env, p, cancelar, jaDevolvido) {
  const faltou = [], itens = (p.itens || []).filter((i) => i && i.autorId && i.livroId && i.tipo !== 'vale');
  for (const aid of [...new Set(itens.map((i) => String(i.autorId)))]) {
    for (let t = 0; ; t++) {
      const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(aid).first(); if (!row) break;
      const u = JSON.parse(row.dados), usadas = new Set(), falta = [];
      for (const i of itens.filter((x) => String(x.autorId) === aid)) {
        const l = (u.livros || []).find((x) => x.id === i.livroId), fmt = i.formato || (l && l.formato) || 'fisico';
        const x = (u.pedidos || []).find((y) => y.id === p.id + '-' + i.livroId && !usadas.has(y) && (!y.formato || y.formato === fmt));
        const devolvido = x && x.estoqueDevolvido !== undefined ? x.estoqueDevolvido : !!jaDevolvido;
        if (x) { usadas.add(x); x.status = PARA_AUTOR_ST[p.status] || x.status; x.estoqueDevolvido = cancelar; }
        if (devolvido === cancelar || !usaEstoque(x && !x.formato ? '' : fmt, l)) continue;
        if (cancelar) l.estoque += qtdItem(i);
        else { if (l.estoque < qtdItem(i)) falta.push(l.titulo || i.titulo); l.estoque = Math.max(0, l.estoque - qtdItem(i)); }
      }
      const g = await env.DB.prepare('UPDATE contas SET dados = ?, atualizado = ? WHERE id = ? AND dados = ?').bind(JSON.stringify(u), agora(), aid, row.dados).run();
      if (g.meta && g.meta.changes === 0) { if (t < 5) continue; throw new Error('Conta ' + aid + ' ocupada.'); }
      faltou.push(...falta); break;
    }
  }
  return faltou;
}
// O autor marcou (ou desmarcou) "Cancelado" no painel dele: o livro volta (ou sai) do estoque.
function estoqueDasLinhas(antes, conta) {
  const era = {}; (antes || []).forEach((x) => { era[x.id] = x.status; });
  conta.pedidos = (conta.pedidos || []).map((x) => {
    const c = x.status === 'cancelado'; if (era[x.id] === undefined || c === (era[x.id] === 'cancelado') || !!x.estoqueDevolvido === c) return x;
    const l = (conta.livros || []).find((y) => x.id === x.pedidoId + '-' + y.id), q = x.qty || parseInt(x.item, 10) || 1;
    if (usaEstoque(x.formato, l)) l.estoque = Math.max(0, l.estoque + (c ? q : -q));
    return Object.assign({}, x, { estoqueDevolvido: c });
  });
}
// A tela pode estar aberta há horas: ela devolve também o estoque que leu, e o servidor aplica só a diferença digitada.
function comEstoqueLido(u) { return Object.assign({}, u, { livros: (u.livros || []).map((l) => l && typeof l.estoque === 'number' ? Object.assign({}, l, { estoqueLido: l.estoque }) : l) }); }
function mesclarEstoque(atual, d) {
  (Array.isArray(d.livros) ? d.livros : []).forEach((l) => {
    if (!l) return; const lido = l.estoqueLido; delete l.estoqueLido;
    const a = (atual.livros || []).find((x) => x && x.id === l.id);
    if (a && typeof lido === 'number' && typeof a.estoque === 'number' && typeof l.estoque === 'number') l.estoque = Math.max(0, a.estoque + l.estoque - lido);
  });
}
// Vale presente: o usado como pagamento recupera o saldo; o que estava sendo comprado deixa de valer.
async function valesDoCancelamento(env, p) {
  if (p.vale && p.vale.codigo && p.vale.valor > 0) {
    const v = await lerVale(env, p.vale.codigo);
    if (v) { v.saldo = centavos(Number(v.saldo) + Number(p.vale.valor)); if (v.status === 'usado') { v.status = 'ativo'; delete v.usadoEm; } v.usos = (v.usos || []).concat([{ pedido: p.id, valor: -p.vale.valor, em: agora() }]).slice(-50); await gravarVale(env, v); }
  }
  for (const c of p.valesGerados || []) { const v = await lerVale(env, c); if (v && v.status === 'pendente') { v.status = 'cancelado'; v.canceladoPeloPedido = true; await gravarVale(env, v); } }
}
async function valesDaReativacao(env, p) {
  let ok = true;
  if (p.vale && p.vale.codigo && p.vale.valor > 0) ok = (await abaterVale(env, p.vale.codigo, p.vale.valor, p.id)) >= p.vale.valor;
  for (const c of p.valesGerados || []) { const v = await lerVale(env, c); if (v && v.canceladoPeloPedido) { v.status = 'pendente'; delete v.canceladoPeloPedido; await gravarVale(env, v); } }
  return ok;
}
// Cancela no banco uma única vez, mesmo com dois cliques ou dois avisos ao mesmo tempo, e só depois devolve o estoque.
// Exclusão em massa pelo ADM, só de pedido sem pagamento. Antes de excluir, confere na operadora se ele não foi pago.
// O livro volta ao estoque e o pedido fica 60 dias em pedidos_excluidos: se alguém pagar um link antigo nesse prazo, ele volta sozinho.
function nuncaPago(p) { return ['aguardando_pagamento', 'cancelado'].includes(p.status) && !p.pagoEm && !(p.pagamentoOnline && p.pagamentoOnline.pago); }
async function excluirPedidos(req, env) {
  const b = await corpo(req), ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String))].filter((x) => /^[\w-]{3,40}$/.test(x)).slice(0, 5), excluidos = [], mantidos = [];
  for (const id of ids) {
    try {
      const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(); if (!row) { excluidos.push(id); continue; }
      let p = JSON.parse(row.dados);
      if (!nuncaPago(p)) { mantidos.push({ id, motivo: 'já foi pago' }); continue; }
      if (p.status === 'aguardando_pagamento') {
        const c = await confirmarRetorno(env, id, {}); if (c && c.pago) { mantidos.push({ id, motivo: 'o pagamento acabou de ser confirmado' }); continue; }
        p = await cancelarPedido(env, id, 'equipe', 'Excluído no ADM', ['aguardando_pagamento']);
      }
      if (!p || p.status !== 'cancelado' || !nuncaPago(p)) { mantidos.push({ id, motivo: 'o pedido mudou agora' }); continue; }
      // Tira as linhas do pedido do painel de cada autor e guarda para o caso de ele voltar.
      const linhas = {};
      for (const aid of [...new Set((p.itens || []).filter((i) => i && i.autorId).map((i) => String(i.autorId)))]) {
        await mudarConta(env, aid, (u) => { const l = (u.pedidos || []).filter((x) => x.pedidoId === id); if (!l.length) return false; linhas[aid] = l; u.pedidos = u.pedidos.filter((x) => x.pedidoId !== id); });
      }
      await env.DB.batch([
        env.DB.prepare('INSERT INTO pedidos_excluidos (id, dados, linhas, criado, excluido) SELECT id, dados, ?, criado, ? FROM pedidos WHERE id = ? ON CONFLICT(id) DO UPDATE SET dados = excluded.dados, linhas = excluded.linhas, excluido = excluded.excluido').bind(JSON.stringify(linhas), agora(), id),
        env.DB.prepare('DELETE FROM pedidos WHERE id = ?').bind(id)
      ]);
      excluidos.push(id);
    } catch (e) { console.error('excluir pedido', id, e && e.stack || e); mantidos.push({ id, motivo: 'não consegui excluir agora' }); }
  }
  return json({ ok: true, excluidos, mantidos });
}
async function mudarConta(env, aid, muda) {
  for (let t = 0; t < 5; t++) {
    const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(aid).first(); if (!row) return;
    const u = JSON.parse(row.dados); if (muda(u) === false) return;
    const g = await env.DB.prepare('UPDATE contas SET dados = ?, atualizado = ? WHERE id = ? AND dados = ?').bind(JSON.stringify(u), agora(), aid, row.dados).run();
    if (!g.meta || g.meta.changes !== 0) return;
  }
  throw new Error('Conta ' + aid + ' ocupada.');
}
// Pago por um link antigo depois de excluído: o pedido volta (como cancelado) e o pagamento segue o caminho normal.
async function restaurarExcluido(env, id) {
  const x = await env.DB.prepare('SELECT dados, linhas, criado FROM pedidos_excluidos WHERE id = ?').bind(id).first(); if (!x) return false;
  await env.DB.batch([
    env.DB.prepare('INSERT INTO pedidos (id, dados, criado) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING').bind(id, x.dados, x.criado),
    env.DB.prepare('DELETE FROM pedidos_excluidos WHERE id = ?').bind(id)
  ]);
  const linhas = JSON.parse(x.linhas || '{}');
  for (const aid of Object.keys(linhas)) await mudarConta(env, aid, (u) => { u.pedidos = (u.pedidos || []).filter((y) => y.pedidoId !== id).concat(linhas[aid]); });
  return true;
}
async function cancelarPedido(env, id, por, motivo, podeDe) {
  for (let t = 0; t < 5; t++) {
    const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(); if (!row) return null;
    const p = JSON.parse(row.dados), ja = !!p.estoqueDevolvido;
    if (!podeDe.includes(p.status)) return p;
    Object.assign(p, { status: 'cancelado', canceladoEm: agora(), canceladoPor: por, canceladoMotivo: texto(motivo, 300), estoqueDevolvido: true });
    const g = await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ? AND dados = ?').bind(JSON.stringify(p), id, row.dados).run();
    if (g.meta && g.meta.changes === 0) continue;
    await estoqueDoPedido(env, p, true, ja); await valesDoCancelamento(env, p);
    return p;
  }
  throw new Falha('Não consegui cancelar agora. Tente de novo.', 409);
}
function donoDoPedido(p, b) {
  const e = limpaEmail(b.email);
  return (!!p.avaliarToken && String(b.token || '') === p.avaliarToken) || (!!e && (e === limpaEmail(p.cliente && p.cliente.email) || e === limpaEmail(p.leitorEmail)));
}
// Botão "Cancelar compra" do site. Sem pagamento: cancela na hora. Já pago: vira pedido de cancelamento para a equipe,
// porque o dinheiro precisa ser devolvido no Mercado Pago, na Pagar.me ou na InfinitePay.
async function clienteCancela(req, env, id) {
  await limitar(env, 'cancela:' + ip(req), 15, 3600, 'Muitas tentativas. Aguarde alguns minutos.');
  const b = await corpo(req), ler = async () => { const r = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(); return r ? JSON.parse(r.dados) : null; };
  let p = await ler();
  if (!p || !donoDoPedido(p, b)) throw new Falha('Não encontramos este pedido com o e-mail da compra.', 404);
  if (p.status === 'aguardando_pagamento') {
    try { await confirmarRetorno(env, id, {}); } catch (e) { console.error('cancelar: conferir pagamento', e); }   // pode ter acabado de pagar
    p = await cancelarPedido(env, id, 'cliente', b.motivo, ['aguardando_pagamento']);
  }
  if (p.status === 'cancelado') return json({ ok: true, status: 'cancelado', mensagem: 'Compra cancelada. Nada será cobrado.' });
  if (p.status !== 'pago') throw new Falha('Este pedido já foi enviado. Fale com contato@solucoesomega.com.br para combinar a devolução.', 409);
  if (!p.cancelamentoPedido) {
    const em = agora();
    for (let t = 0; t < 5; t++) {
      const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(), x = JSON.parse(row.dados); if (x.cancelamentoPedido) break;
      x.cancelamentoPedido = { em, motivo: texto(b.motivo, 300) };
      const g = await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ? AND dados = ?').bind(JSON.stringify(x), id, row.dados).run(); if (!g.meta || g.meta.changes !== 0) break;
    }
    try { await avisarEquipe(env, 'Cliente pediu para cancelar o pedido ' + id, emailPadrao(env, 'Pedido de cancelamento', '<p>O pedido <strong>' + escHtml(id) + '</strong> já está pago e o cliente pediu o cancelamento.</p><p>Devolva o valor na forma de pagamento usada (' + ({ mercadopago: 'Mercado Pago', pagarme: 'Pagar.me', infinitepay: 'InfinitePay' }[p.pagamentoOnline && p.pagamentoOnline.gateway] || 'veja no pedido') + ') e mude o pedido para Cancelado no Painel ADM. O livro volta sozinho ao estoque.</p>', { texto: 'Abrir Painel ADM', link: siteLivros(env) + '/admin#pedidos' })); } catch (e) { console.error('email cancelamento', e); }
  }
  return json({ ok: true, status: 'pago', solicitado: true, mensagem: 'Recebemos seu pedido de cancelamento. A equipe vai devolver o valor e confirmar.' });
}
// Situação atual dos pedidos guardados no aparelho do comprador (cada um com a senha própria do pedido).
async function situacaoPedidos(req, env) {
  await limitar(env, 'situ:' + ip(req), 60, 600, 'Muitas consultas. Aguarde alguns minutos.');
  const out = {};
  for (const x of ((await corpo(req)).pedidos || []).slice(0, 30)) {
    const r = x && x.token && await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(String(x.id)).first(), p = r && JSON.parse(r.dados);
    if (p && donoDoPedido(p, { token: x.token })) out[p.id] = { status: p.status, solicitado: !!p.cancelamentoPedido && p.status === 'pago', vales: /^(pago|enviado|entregue)$/.test(p.status) && Array.isArray(p.valesGerados) ? p.valesGerados : [], livros: /^(pago|enviado|entregue)$/.test(p.status) ? (p.leituras || []).map((l) => ({ codigo: l.codigo, titulo: l.titulo, formato: l.formato })) : [] };
  }
  return json({ pedidos: out });
}

// "Avise-me quando disponível": o leitor deixa e-mail e/ou WhatsApp para um livro sem estoque.
// ---------------------------------------------------------------- páginas por livro e por autor, feed Meta e sitemap
async function garantirSchema(env) {
  if (schemaPronto) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  // Bancos antigos não têm a coluna "protegida": acrescenta sem derrubar nada.
  try { await env.DB.prepare('ALTER TABLE midias ADD COLUMN protegida INTEGER NOT NULL DEFAULT 0').run(); } catch (e) {}
  schemaPronto = true;
}
function slugify(t) {
  return String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) || 'item';
}
// Slug é gerado uma vez e gravado no cadastro: depois de publicado, nunca muda.
async function resolverSlugs(env) {
  const rs = await env.DB.prepare('SELECT id, dados FROM contas').all();
  const contas = rs.results.map((x) => ({ id: x.id, u: JSON.parse(x.dados) }));
  const autores = new Set(contas.map((c) => c.u.slugAutor).filter(Boolean));
  const livros = new Set();
  contas.forEach((c) => (c.u.livros || []).forEach((l) => { if (l && l.slug) livros.add(l.slug); }));
  const gravar = [];
  contas.forEach((c) => {
    let mudou = false;
    if (!c.u.slugAutor) {
      const base = slugify(c.u.nome); let s = base, n = 2;
      while (autores.has(s)) s = base + '-' + (n++);
      c.u.slugAutor = s; autores.add(s); mudou = true;
    }
    (c.u.livros || []).forEach((l) => {
      if (!l || l.slug) return;
      const base = slugify(l.titulo); let s = base, n = 2;
      while (livros.has(s)) s = base + '-' + (n++);
      l.slug = s; livros.add(s); mudou = true;
    });
    if (mudou) gravar.push(c);
  });
  for (const c of gravar) await env.DB.prepare('UPDATE contas SET dados = ? WHERE id = ?').bind(JSON.stringify(c.u), c.id).run();
}
// Só o que é público: autores aprovados e seus livros ativos e não ocultos.
async function catalogoPublico(env) {
  await resolverSlugs(env);
  const rs = await env.DB.prepare("SELECT dados FROM contas WHERE status = 'ativo'").all();
  const autores = [], livros = [];
  rs.results.map((x) => JSON.parse(x.dados)).forEach((u) => {
    if (!((u.tipo === 'autor' || u.tipo === 'ambos') && u.autorAprovado)) return;
    const c = u.cadastro || {};
    const autor = { slug: u.slugAutor, id: u.id, nome: u.nome || '', cidade: c.city || '', uf: c.uf || c.state || '', bio: c.bio || u.desc || '', redes: (u.perfil && u.perfil.redes) || null, foto: (u.perfil && u.perfil.foto) || '' };
    autores.push(autor);
    vitrine(u).livros.forEach((l) => livros.push({ autor, livro: l, avaliacoes: (u.avaliacoes || []).filter((a) => a.livroId === l.id && !a.oculta) }));
  });
  return { autores, livros };
}
function xmlEsc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c])); }
function textoPuro(t) { return String(t || '').replace(/<[^>]*>/g, '').replace(/^\s*#{1,6}\s+/gm, '').replace(/\*\*|__/g, '').replace(/^\s*[-•*]\s+/gm, '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim(); }
function precoMeta(v) { return (Math.round(Number(v) * 100) / 100).toFixed(2) + ' BRL'; }
function imagemPublica(src, base) {
  const s = String(src || '');
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('/api/')) return base + s;
  return '';
}
async function feedMeta(env) {
  const base = siteLivros(env);
  const { livros } = await catalogoPublico(env);
  const itens = [];
  livros.forEach(({ autor, livro: l }) => {
    if (!l || !l.slug || l.ativo === false || l.oculto) return;
    const img = imagemPublica(l.capa, base);
    if (!img) return; // o Catálogo da Meta exige imagem pública: sem capa pública, o livro fica fora do feed
    const preco = Number(l.preco) || 0, ant = Number(l.precoAnterior) || 0;
    const promo = ant > preco && preco > 0;
    const semEstoque = l.formato !== 'ebook' && typeof l.estoque === 'number' && l.estoque <= 0;
    const sinopse = textoPuro(l.sinopse);
    itens.push('<item>' +
      '<g:id>' + xmlEsc((autor.id + '_' + l.id).slice(0, 100)) + '</g:id>' +
      '<g:title>' + xmlEsc(String(l.titulo).slice(0, 200)) + '</g:title>' +
      '<g:description>' + xmlEsc((sinopse || ('Livro de ' + autor.nome + ': ' + l.titulo)).slice(0, 5000)) + '</g:description>' +
      '<g:link>' + xmlEsc(base + '/livros/' + l.slug) + '</g:link>' +
      '<g:image_link>' + xmlEsc(img) + '</g:image_link>' +
      '<g:price>' + precoMeta(promo ? ant : preco) + '</g:price>' +
      (promo ? '<g:sale_price>' + precoMeta(preco) + '</g:sale_price>' : '') +
      '<g:availability>' + (semEstoque ? 'out of stock' : 'in stock') + '</g:availability>' +
      '<g:condition>new</g:condition>' +
      '<g:brand>' + xmlEsc('Soluções Omega') + '</g:brand>' +
      '<g:google_product_category>Media &gt; Books</g:google_product_category>' +
      '<g:product_type>' + xmlEsc(l.genero || 'Livros') + '</g:product_type>' +
      '</item>');
  });
  return '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel>' +
    '<title>Soluções Omega Livros</title><link>' + xmlEsc(base) + '</link><description>Catálogo de livros</description>' + itens.join('') + '</channel></rss>';
}
// O Google precisa destes endereços para ver as capas e montar a vitrine. O resto da API continua fechado.
const API_ABERTA = ['/api/midia/', '/api/publico', '/api/estado', '/api/promocao'];
async function sitemapServicos(env) {
  const cats = await categoriasServicos(env), l = ['/', '/cadastro-prestador'].concat(cats.length ? ['/servicos'] : [], cats.map((c) => '/servicos/' + c.slug));
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + l.map((u) => '<url><loc>' + xmlEsc(SITE_SERVICOS + u) + '</loc></url>').join('') + '</urlset>';
}
async function sitemap(env) {
  const base = siteLivros(env);
  const { autores, livros } = await catalogoPublico(env);
  const artigos = await lerArtigos(env, true);
  const cats = await categoriasPublicas(env, livros);
  const urls = [base + '/', base + '/vale-presente', base + '/blog'].concat(cats.length ? [base + '/categorias'] : [], cats.map((c) => base + '/categorias/' + c.slug))
    .concat(livros.filter((x) => x.livro && x.livro.slug && x.livro.ativo !== false && !x.livro.oculto).map((x) => base + '/livros/' + x.livro.slug))
    .concat(autores.filter((a) => a.slug).map((a) => base + '/autores/' + a.slug));
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    urls.map((u) => '<url><loc>' + xmlEsc(u) + '</loc></url>').join('') +
    artigos.map((a) => '<url><loc>' + xmlEsc(base + '/blog/' + a.slug) + '</loc><lastmod>' + xmlEsc(a.atualizado || a.publicado) + '</lastmod></url>').join('') + '</urlset>';
}
const HTML_HEADERS = { 'Content-Type': 'text/html; charset=utf-8' };
function paginaNaoEncontrada(base, o) {
  return new Response('<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>' + escHtml(o.titulo) + ' | Soluções Omega</title></head>' +
    '<body style="font-family:Arial,sans-serif;text-align:center;padding:60px 20px;color:#0b1f3a"><h1>' + escHtml(o.titulo) + '</h1><p>' + escHtml(o.texto) + '</p><p><a href="' + (o.link ? o.link[0] : base + '/livros') + '">' + (o.link ? o.link[1] : 'Ver todos os livros') + '</a></p></body></html>', { status: 404, headers: HTML_HEADERS });
}
// Entrega a própria página da livraria (livros.html) com o título, a descrição e as tags de compartilhamento deste item.
async function paginaComSeo(req, env, m) {
  const res = await env.ASSETS.fetch(new Request(new URL('/livros', req.url), req));
  if (!res.ok) return res;
  const meta = [
    '<link rel="canonical" href="' + escHtml(m.url) + '">',
    '<meta name="description" content="' + escHtml(m.desc) + '">',
    '<meta property="og:type" content="' + (m.tipo === 'livro' ? 'book' : 'profile') + '">',
    '<meta property="og:site_name" content="Soluções Omega Livros">',
    '<meta property="og:title" content="' + escHtml(m.titulo) + '">',
    '<meta property="og:description" content="' + escHtml(m.desc) + '">',
    '<meta property="og:url" content="' + escHtml(m.url) + '">',
    m.imagem ? '<meta property="og:image" content="' + escHtml(m.imagem) + '">' : '',
    '<meta name="twitter:card" content="' + (m.imagem ? 'summary_large_image' : 'summary') + '">',
    m.ld ? jsonLd(m.ld) : '',
    '<script>window.OMEGA_PAGINA=' + JSON.stringify(m.dados).replace(/</g, '\\u003c') + ';</script>'
  ].join('');
  return new HTMLRewriter()
    .on('title', { element(el) { el.setInnerContent(m.titulo); } })
    .on('meta[name="description"]', { element(el) { el.remove(); } })
    .on('link[rel="canonical"]', { element(el) { el.remove(); } })
    .on('head', { element(el) { el.append(meta, { html: true }); } })
    .transform(res);
}
async function paginaLivroHtml(req, env, slug) {
  const base = siteLivros(env);
  const { livros } = await catalogoPublico(env);
  const it = livros.find((x) => x.livro.slug === slug && x.livro.ativo !== false && !x.livro.oculto);
  if (!it) return paginaNaoEncontrada(base, { titulo: 'Livro não encontrado', texto: 'Este livro não está mais disponível.' });
  const l = it.livro, a = it.autor;
  const desc = textoPuro(l.sinopse).slice(0, 155) || (l.titulo + ' por ' + a.nome);
  return paginaComSeo(req, env, {
    tipo: 'livro', titulo: l.titulo + ' – ' + a.nome + ' | Soluções Omega Livros', desc, url: base + '/livros/' + l.slug,
    imagem: imagemPublica(l.capa, base), ld: dadosLivroLd(l, a, it.avaliacoes, base),
    dados: { tipo: 'livro', slug: l.slug, nota: l.nota || 0, total: it.avaliacoes.length, avaliacoes: it.avaliacoes.slice(0, 20).map((x) => ({ cliente: x.cliente, nota: x.nota, texto: x.texto, data: x.data })) }
  });
}
async function paginaAutorHtml(req, env, slug) {
  const base = siteLivros(env);
  const { autores } = await catalogoPublico(env);
  const a = autores.find((x) => x.slug === slug);
  if (!a) return paginaNaoEncontrada(base, { titulo: 'Autor não encontrado', texto: 'Esta loja não está mais disponível.' });
  const desc = textoPuro(a.bio).slice(0, 155) || ('Livros de ' + a.nome + ' na Soluções Omega Livros.');
  return paginaComSeo(req, env, {
    tipo: 'autor', titulo: a.nome + ' – Livros | Soluções Omega Livros', desc, url: base + '/autores/' + a.slug,
    imagem: /^https?:\/\//i.test(a.foto) ? a.foto : '',
    dados: { tipo: 'autor', slug: a.slug, autor: { id: a.id, nome: a.nome, cidade: a.cidade, uf: a.uf, bio: a.bio, redes: a.redes } }
  });
}
// ---------------------------------------------------------------- blog
// Os artigos são escritos no ADM (aba Blog) e entregues prontos pelo Worker em /blog e /blog/<endereco>,
// sem depender de JavaScript: título, descrição, imagem e dados estruturados já vão no HTML.
const BLOG_POR_PAGINA = 12;
const NOME_LOJA = 'Soluções Omega Livros';
function linkSeguro(u) { u = String(u || '').trim(); return /^https?:\/\/[^\s"'<>]+$/i.test(u) || /^\/(?!\/)[^\s"'<>]*$/.test(u) ? u : ''; }
function imagemSegura(u) { u = String(u || '').trim(); return /^\/api\/midia\/[a-f0-9]{16,64}$/.test(u) || /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : ''; }
function jsonLd(o) { return '<script type="application/ld+json">' + JSON.stringify(o).replace(/</g, '\\u003c') + '</script>'; }
function dataBr(iso) { try { return new Date(iso).toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Sao_Paulo' }); } catch (e) { return ''; } }
// Formatação simples: ## título, ### subtítulo, **negrito**, *itálico*, - lista, 1. lista, > citação, [texto](link), ![descrição](imagem).
function linhaBlog(s) {
  const guardados = [], guarda = (h) => '\u0000' + (guardados.push(h) - 1) + '\u0000';
  s = String(s).replace(/\u0000/g, '')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, u) => { const i = imagemSegura(u); return i ? guarda('<img src="' + escHtml(i) + '" alt="' + escHtml(alt) + '" loading="lazy">') : alt; })
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => { const l = linkSeguro(u); return l ? guarda('<a href="' + escHtml(l) + '">' + escHtml(t) + '</a>') : t; });
  return escHtml(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<em>$2</em>').replace(/\u0000(\d+)\u0000/g, (_, n) => guardados[+n]);
}
function textoBlogHtml(t) {
  const out = []; let par = [], lista = '';
  const fechaPar = () => { if (par.length) { out.push('<p>' + par.map(linhaBlog).join('<br>') + '</p>'); par = []; } };
  const fechaLista = () => { if (lista) { out.push('</' + lista + '>'); lista = ''; } };
  const item = (tag, s) => { fechaPar(); if (lista !== tag) { fechaLista(); out.push('<' + tag + '>'); lista = tag; } out.push('<li>' + linhaBlog(s) + '</li>'); };
  String(t || '').replace(/\r/g, '').split('\n').forEach((ln) => {
    const s = ln.trim(); let m;
    if (!s) { fechaPar(); fechaLista(); return; }
    if ((m = /^(#{1,6})\s+(.+)$/.exec(s))) { fechaPar(); fechaLista(); const h = m[1].length <= 2 ? 'h2' : 'h3'; out.push('<' + h + '>' + linhaBlog(m[2]) + '</' + h + '>'); return; }
    if ((m = /^[-•*]\s+(.+)$/.exec(s))) return item('ul', m[1]);
    if ((m = /^\d+[.)]\s+(.+)$/.exec(s))) return item('ol', m[1]);
    fechaLista();
    if ((m = /^>\s*(.+)$/.exec(s))) { fechaPar(); out.push('<blockquote>' + linhaBlog(m[1]) + '</blockquote>'); return; }
    if (/^!\[[^\]]*\]\([^)\s]+\)$/.test(s)) { fechaPar(); out.push('<figure>' + linhaBlog(s) + '</figure>'); return; }
    par.push(s);
  });
  fechaPar(); fechaLista();
  return out.join('\n');
}
function textoLimpoBlog(t) { return textoPuro(String(t || '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/^\s*(>|\d+[.)])\s+/gm, '')); }
function resumoBlog(a) {
  if (a.descricao) return a.descricao;
  const t = textoLimpoBlog(a.texto); return t.length > 155 ? t.slice(0, 154).replace(/\s+\S*$/, '') + '…' : t;
}
async function lerArtigos(env, soPublicados) {
  const rs = await env.DB.prepare('SELECT dados FROM artigos' + (soPublicados ? " WHERE status = 'publicado'" : '') + ' ORDER BY COALESCE(publicado, criado) DESC').all();
  return rs.results.map((x) => JSON.parse(x.dados));
}
const CSS_BLOG = '*{box-sizing:border-box}body{margin:0;font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:#1c2733;background:#fff;line-height:1.7;font-size:17px}a{color:#17579b}img{max-width:100%;height:auto}' +
  '.tp{background:#0b2a4a}.tp>div,.cx{max-width:1080px;margin:0 auto;padding:0 20px}.tp>div{display:flex;align-items:center;gap:8px 28px;flex-wrap:wrap;padding-top:12px;padding-bottom:12px}.tp .lg{background:#fff;border-radius:10px;padding:5px 12px;display:flex}.tp .lg img{height:48px;width:auto;display:block}.tp nav{display:flex;gap:4px;flex-wrap:wrap}.tp nav a{color:#fff;text-decoration:none;font-weight:600;font-size:15px;padding:10px 12px}.tp nav a[aria-current]{color:#f7c52b}' +
  '.cx{padding-top:28px;padding-bottom:64px;min-height:60vh}.mg{font-size:14px;color:#56636f;margin-bottom:22px}h1{font-size:clamp(28px,4.6vw,42px);line-height:1.18;color:#0b2a4a;margin:0 0 12px;text-wrap:balance}.dt{color:#56636f;font-size:15px;margin:0 0 24px}' +
  'article{max-width:720px;margin:0 auto}article .cp{width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:12px;margin:0 0 26px;display:block}article h2{font-size:26px;line-height:1.3;color:#0b2a4a;margin:38px 0 10px}article h3{font-size:20px;line-height:1.35;color:#0b2a4a;margin:28px 0 8px}article p{margin:0 0 18px}article li{margin:6px 0}article figure{margin:26px 0}article figure img{border-radius:10px;display:block}article blockquote{margin:24px 0;padding:4px 0 4px 20px;border-left:3px solid #f7c52b;font-size:19px}article,.at{overflow-wrap:anywhere}' +
  '.sc{margin-top:52px;border-top:1px solid #dfe5ea;padding-top:26px}.sc h2{font-size:22px;color:#0b2a4a;margin:0 0 18px}.lv{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:24px}.lv a{text-decoration:none;color:#1c2733;font-size:15px;line-height:1.4}.lv img{width:100%;height:210px;object-fit:contain;background:#f3f6f8;border-radius:8px;margin-bottom:8px;display:block}.lv b{display:block;color:#0b2a4a}' +
  '.at{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:34px 28px}.at a{text-decoration:none;color:inherit;display:block}.at img,.at .sm{width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:10px;background:#e6edf3;display:block;margin-bottom:12px}.at h2,.at h3{font-size:20px;line-height:1.3;color:#0b2a4a;margin:0 0 6px}.at a:hover h2,.at a:hover h3{text-decoration:underline}.at p{margin:0 0 6px;font-size:15.5px;line-height:1.55}.at small{color:#56636f;font-size:14px}.pg{display:flex;justify-content:space-between;margin-top:40px}' +
  '.bts{display:flex;gap:10px;flex-wrap:wrap}.bt{background:#f7c52b;color:#0b2a4a;font-weight:700;text-decoration:none;padding:12px 24px;border-radius:999px}main li{margin:8px 0}' +
  'footer{background:#0b2a4a;color:#d5dee7;font-size:14px;padding:26px 20px;text-align:center}footer a{color:#fff}a:focus-visible{outline:3px solid #f7c52b;outline-offset:2px}';
function molduraBlog(env, m, miolo) {
  const base = siteLivros(env), nome = m.servicos ? 'Soluções Omega' : NOME_LOJA, raiz = m.servicos ? base : '', logo = m.servicos ? '/assets/img/logo-solucoes-omega.png' : '/assets/img/logo-livros.png';
  return '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' + escHtml(m.titulo) + '</title>' +
    '<meta name="description" content="' + escHtml(m.desc) + '"><link rel="canonical" href="' + escHtml(m.url) + '">' +
    '<meta name="robots" content="' + (m.noindex ? 'noindex' : 'index, follow, max-image-preview:large') + '">' +
    '<meta property="og:locale" content="pt_BR"><meta property="og:type" content="' + (m.artigo ? 'article' : 'website') + '"><meta property="og:site_name" content="' + nome + '"><meta property="og:title" content="' + escHtml(m.og || m.titulo) + '"><meta property="og:description" content="' + escHtml(m.desc) + '"><meta property="og:url" content="' + escHtml(m.url) + '">' +
    (m.imagem ? '<meta property="og:image" content="' + escHtml(m.imagem) + '">' : '') + '<meta name="twitter:card" content="' + (m.imagem ? 'summary_large_image' : 'summary') + '">' +
    (m.ld || []).map(jsonLd).join('') + '<style>' + CSS_BLOG + '</style></head><body>' +
    '<header class="tp"><div><a class="lg" href="/" aria-label="' + nome + ', início"><img src="' + logo + '" alt="' + nome + '" onerror="this.onerror=null;this.src=\'/assets/img/logo-solucoes-omega.png\'"></a><nav aria-label="Principal"><a href="' + raiz + '/livros">Livros</a>' + [['categorias', '/categorias', 'Categorias'], ['vale', '/vale-presente', 'Vale-presente'], ['blog', '/blog', 'Blog']].map((x) => '<a href="' + raiz + x[1] + '"' + (m.aba === x[0] ? ' aria-current="page"' : '') + '>' + x[2] + '</a>').join('') + '<a href="' + SITE_SERVICOS + '/servicos"' + (m.aba === 'servicos' ? ' aria-current="page"' : '') + '>Serviços</a></nav></div></header>' +
    '<main class="cx">' + miolo + '</main><footer>© ' + new Date().getFullYear() + ' Soluções Omega. <a href="' + base + '/livros">Ver todos os livros</a></footer></body></html>';
}
function cartaoArtigo(a, h) {
  return '<a href="/blog/' + a.slug + '">' + (imagemSegura(a.capa) ? '<img src="' + escHtml(a.capa) + '" alt="" loading="lazy">' : '<span class="sm"></span>') + '<' + h + '>' + escHtml(a.titulo) + '</' + h + '><p>' + escHtml(resumoBlog(a)) + '</p><small>' + dataBr(a.publicado) + '</small></a>';
}
function migalhasLd(base, itens) {
  return { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: itens.map((x, i) => ({ '@type': 'ListItem', position: i + 1, name: x[0], item: base + x[1] })) };
}
async function artigoHtml(env, a, previa) {
  const base = siteLivros(env), url = base + '/blog/' + a.slug, desc = resumoBlog(a), img = imagemPublica(imagemSegura(a.capa), base);
  const { livros } = (a.livros || []).length ? await catalogoPublico(env) : { livros: [] };
  const rel = (a.livros || []).map((id) => livros.find((x) => x.autor.id + '|' + x.livro.id === id)).filter((x) => x && x.livro.slug);
  const outros = previa ? [] : (await lerArtigos(env, true)).filter((x) => x.id !== a.id).slice(0, 3);
  const org = { '@type': 'Organization', name: NOME_LOJA, url: base, logo: { '@type': 'ImageObject', url: base + '/assets/img/logo-livros.png' } };
  const ld = { '@context': 'https://schema.org', '@type': 'BlogPosting', headline: a.titulo, description: desc, mainEntityOfPage: url, url, inLanguage: 'pt-BR', datePublished: a.publicado || a.criado, dateModified: a.atualizado || a.publicado || a.criado, author: a.autor ? { '@type': 'Person', name: a.autor } : { '@type': 'Organization', name: NOME_LOJA, url: base }, publisher: org };
  if (img) ld.image = [img];
  const miolo = '<article><nav class="mg" aria-label="Você está em"><a href="/livros">Livros</a> › <a href="/blog">Blog</a></nav><h1>' + escHtml(a.titulo) + '</h1><p class="dt">' + escHtml(a.autor || 'Equipe Soluções Omega') + ' · <time datetime="' + escHtml(a.publicado || a.criado) + '">' + dataBr(a.publicado || a.criado) + '</time></p>' +
    (imagemSegura(a.capa) ? '<img class="cp" src="' + escHtml(a.capa) + '" alt="' + escHtml(a.capaAlt || a.titulo) + '">' : '') + textoBlogHtml(a.texto) +
    (rel.length ? '<section class="sc"><h2>Livros citados neste artigo</h2><div class="lv">' + rel.map((x) => '<a href="/livros/' + x.livro.slug + '">' + (imagemPublica(x.livro.capa, base) ? '<img src="' + escHtml(x.livro.capa) + '" alt="Capa do livro ' + escHtml(x.livro.titulo) + '" loading="lazy">' : '') + '<b>' + escHtml(x.livro.titulo) + '</b>' + escHtml(x.autor.nome) + '</a>').join('') + '</div></section>' : '') + '</article>' +
    (outros.length ? '<section class="sc"><h2>Leia também</h2><div class="at">' + outros.map((x) => cartaoArtigo(x, 'h3')).join('') + '</div></section>' : '');
  return molduraBlog(env, { artigo: true, titulo: a.titulo + ' | Soluções Omega', og: a.titulo, desc, url, imagem: img, noindex: previa, ld: [ld, migalhasLd(base, [['Livros', '/livros'], ['Blog', '/blog'], [a.titulo, '/blog/' + a.slug]])] }, miolo);
}
async function rotaBlog(env, url, p) {
  const base = siteLivros(env);
  if ((url.hostname || '').toLowerCase().startsWith('servicos.')) return Response.redirect(base + p + url.search, 301);
  const slug = p.slice(6), h = Object.assign({ 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' }, HTML_HEADERS);
  if (slug) {
    const row = await env.DB.prepare("SELECT dados FROM artigos WHERE slug = ? AND status = 'publicado'").bind(slug).first();
    if (!row) return paginaNaoEncontrada(base, { titulo: 'Artigo não encontrado', texto: 'Este artigo não está mais disponível.' });
    return new Response(await artigoHtml(env, JSON.parse(row.dados), false), { headers: h });
  }
  const todos = await lerArtigos(env, true), total = Math.max(1, Math.ceil(todos.length / BLOG_POR_PAGINA)), n = Math.max(1, parseInt(url.searchParams.get('pagina'), 10) || 1);
  if (n > total) return paginaNaoEncontrada(base, { titulo: 'Página não encontrada', texto: 'O blog não tem esta página.' });
  const end = (i) => '/blog' + (i > 1 ? '?pagina=' + i : ''), lista = todos.slice((n - 1) * BLOG_POR_PAGINA, n * BLOG_POR_PAGINA);
  const desc = 'Dicas de leitura, novidades dos autores e artigos sobre livros no blog da Soluções Omega.';
  return new Response(molduraBlog(env, { titulo: 'Blog' + (n > 1 ? ' – página ' + n : '') + ' | ' + NOME_LOJA, desc, url: base + end(n), aba: 'blog', ld: [migalhasLd(base, [['Livros', '/livros'], ['Blog', '/blog']])] },
    '<h1>Blog</h1><p class="dt">Dicas de leitura, novidades dos autores e artigos sobre livros.</p>' + (lista.length ? '<div class="at">' + lista.map((a) => cartaoArtigo(a, 'h2')).join('') + '</div>' : '<p>Os primeiros artigos chegam em breve.</p>') +
    (total > 1 ? '<nav class="pg" aria-label="Páginas do blog">' + (n > 1 ? '<a href="' + end(n - 1) + '">‹ Mais recentes</a>' : '<span></span>') + (n < total ? '<a href="' + end(n + 1) + '">Mais antigos ›</a>' : '') + '</nav>' : '')), { headers: h });
}
// ---- ADM: aba Blog
function artigoDoCorpo(b) {
  return { titulo: texto(b.titulo, 160).trim(), descricao: texto(b.descricao, 200).replace(/\s+/g, ' ').trim(), autor: texto(b.autor, 90).trim(), capa: imagemSegura(b.capa), capaAlt: texto(b.capaAlt, 160).trim(), texto: texto(b.texto, 100000),
    livros: (Array.isArray(b.livros) ? b.livros : []).filter((x) => typeof x === 'string' && x.length < 120).slice(0, 12) };
}
async function adminSalvarArtigo(req, env, id) {
  const b = await corpo(req), novo = artigoDoCorpo(b), publicar = b.status === 'publicado';
  const row = id ? await env.DB.prepare('SELECT dados FROM artigos WHERE id = ?').bind(id).first() : null;
  if (id && !row) throw new Falha('Artigo não encontrado.', 404);
  const atual = row ? JSON.parse(row.dados) : null, hora = agora();
  if (atual && b.versao && b.versao !== atual.atualizado) throw new Falha('Este artigo foi alterado em outra tela. Abra o artigo de novo antes de salvar.', 409);
  if (!novo.titulo) throw new Falha('Escreva o título do artigo.');
  if (publicar && textoLimpoBlog(novo.texto).length < 100) throw new Falha('O texto está muito curto para publicar. Salve como rascunho ou escreva mais.');
  // Depois da primeira publicação o endereço não muda mais: trocar perderia a posição no Google.
  let slug = atual && atual.publicado ? atual.slug : slugify(b.slug || novo.titulo);
  if (!atual || atual.slug !== slug) {
    const raiz = slug; let n = 2;
    while (await env.DB.prepare('SELECT 1 AS x FROM artigos WHERE slug = ? AND id <> ?').bind(slug, id || '').first()) slug = raiz + '-' + (n++);
  }
  const a = Object.assign({ id: id || 'art_' + rand(8), criado: hora }, atual || {}, novo, { slug, status: publicar ? 'publicado' : 'rascunho', atualizado: hora });
  if (publicar && !a.publicado) a.publicado = hora;
  await env.DB.prepare('INSERT INTO artigos (id, slug, status, dados, criado, publicado) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, status = excluded.status, dados = excluded.dados, publicado = excluded.publicado').bind(a.id, a.slug, a.status, JSON.stringify(a), a.criado, a.publicado || null).run();
  memoInicio = null; return json({ ok: true, artigo: a, link: siteLivros(env) + '/blog/' + a.slug });
}
async function adminExcluirArtigo(env, id) {
  const row = await env.DB.prepare('SELECT dados FROM artigos WHERE id = ?').bind(id).first(); if (!row) throw new Falha('Artigo não encontrado.', 404);
  await env.DB.prepare('DELETE FROM artigos WHERE id = ?').bind(id).run(); memoInicio = null;
  // Apaga só as imagens deste artigo que nenhum outro usa.
  const resto = JSON.stringify(await lerArtigos(env, false)), ids = [...new Set([...row.dados.matchAll(/\/api\/midia\/([a-f0-9]{16,64})/g)].map((x) => x[1]))].filter((x) => !resto.includes(x));
  for (const m of ids) {
    if (!(await env.DB.prepare("SELECT 1 AS x FROM midias WHERE id = ? AND dono = 'blog'").bind(m).first())) continue;
    await env.DB.batch([env.DB.prepare('DELETE FROM midia_partes WHERE midia_id = ?').bind(m), env.DB.prepare('DELETE FROM midias WHERE id = ?').bind(m)]);
  }
  return json({ ok: true });
}
async function adminImagemBlog(req, env) {
  const src = String((await corpo(req)).imagem || '');
  if (!/^data:image\/(jpeg|png|webp);base64,/.test(src)) throw new Falha('Envie uma imagem JPG, PNG ou WebP.');
  const stmts = [], link = gravarMidia(env.DB, src, 'blog', stmts, false);
  await env.DB.batch(stmts); return json({ ok: true, link }, 201);
}
async function adminPreviaArtigo(req, env) {
  const b = await corpo(req), a = artigoDoCorpo(b);
  return json({ ok: true, html: await artigoHtml(env, Object.assign(a, { id: 'previa', titulo: a.titulo || 'Sem título', slug: slugify(b.slug || a.titulo), criado: agora(), publicado: texto(b.publicado, 30) || agora() }), true) });
}
// Dados do livro para o Google: preço, estoque e, quando há avaliação de comprador, a nota.
function dadosLivroLd(l, a, avs, base) {
  const fm = l.formatos || {}, precos = ['fisico', 'ebook', 'audio'].filter((k) => fm[k] && fm[k].ativo && Number(fm[k].preco) > 0).map((k) => Number(fm[k].preco));
  const preco = precos.length ? Math.min.apply(null, precos) : Number(l.preco) || 0, url = base + '/livros/' + l.slug, img = imagemPublica(l.capa, base), isbn = String(l.isbn || '').replace(/[^0-9Xx]/g, '');
  const d = { '@context': 'https://schema.org', '@type': ['Product', 'Book'], name: l.titulo, url, description: textoPuro(l.sinopse).slice(0, 5000) || (l.titulo + ' por ' + a.nome), author: { '@type': 'Person', name: a.nome } };
  if (img) d.image = [img];
  if (/^(\d{13}|\d{9}[\dXx])$/.test(isbn)) d.isbn = isbn;
  if (preco > 0) d.offers = { '@type': 'Offer', url, price: preco.toFixed(2), priceCurrency: 'BRL', itemCondition: 'https://schema.org/NewCondition', availability: 'https://schema.org/' + ((l.formato || 'fisico') === 'fisico' && typeof l.estoque === 'number' && l.estoque <= 0 ? 'OutOfStock' : 'InStock') };
  if (avs.length) {
    d.aggregateRating = { '@type': 'AggregateRating', ratingValue: l.nota, reviewCount: avs.length, bestRating: 5, worstRating: 1 };
    d.review = avs.slice(0, 20).map((x) => Object.assign({ '@type': 'Review', author: { '@type': 'Person', name: x.cliente || 'Cliente' }, datePublished: String(x.data || '').slice(0, 10), reviewRating: { '@type': 'Rating', ratingValue: x.nota, bestRating: 5, worstRating: 1 } }, x.texto ? { reviewBody: x.texto } : {}));
  }
  return d;
}
// ---------------------------------------------------------------- categorias, vale-presente e página inicial
// Mesmos gêneros da página da loja, usados enquanto o ADM não salvar uma lista própria em Catálogo.
const GENEROS_PADRAO = [['suspense', 'Suspense e Policial'], ['romance', 'Romance'], ['educacao', 'Educativos e Acadêmicos'], ['mentalidade', 'Mentalidade e Desenvolvimento'], ['negocios', 'Negócios e Carreira'], ['saude', 'Saúde e Bem-Estar'], ['espiritualidade', 'Espiritualidade e Fé'], ['infantil', 'Infantis e Juvenis'], ['biografia', 'Biografias'], ['autoajuda', 'Autoajuda'], ['ficcao', 'Ficção e Aventura']].map((g) => ({ key: g[0], label: g[1] }));
async function lerConfigObj(env, chave) {
  const r = await env.DB.prepare('SELECT dados FROM config WHERE chave = ?').bind(chave).first();
  try { return JSON.parse(r.dados); } catch (e) { return null; }
}
// Só entram categorias com livro à venda e que não foram escondidas no ADM: página vazia atrapalha no Google.
async function categoriasPublicas(env, livros) {
  const cat = await lerConfigObj(env, 'catalogo'), ocultos = await lerConfigObj(env, 'ocultos') || [], usados = new Set();
  return (cat && Array.isArray(cat.generos) && cat.generos.length ? cat.generos : GENEROS_PADRAO).filter((g) => !ocultos.includes('genero:' + g.key)).map((g) => {
    let slug = slugify(g.label), n = 2; const raiz = slug; while (usados.has(slug)) slug = raiz + '-' + (n++); usados.add(slug);
    return { slug, nome: g.label, livros: livros.filter((x) => x.livro.slug && x.livro.genero === g.key) };
  }).filter((c) => c.livros.length);
}
function menorPreco(l) {
  const fm = l.formatos || {}, ps = ['fisico', 'ebook', 'audio'].filter((k) => fm[k] && fm[k].ativo && Number(fm[k].preco) > 0).map((k) => Number(fm[k].preco));
  return ps.length ? Math.min.apply(null, ps) : Number(l.preco) || 0;
}
function cartaoLivro(x, base) {
  const l = x.livro, preco = menorPreco(l);
  return '<a href="/livros/' + escHtml(l.slug) + '">' + (imagemPublica(l.capa, base) ? '<img src="' + escHtml(l.capa) + '" alt="Capa do livro ' + escHtml(l.titulo) + '" loading="lazy">' : '') + '<b>' + escHtml(l.titulo) + '</b>' + escHtml(x.autor.nome) + (preco > 0 ? '<br>' + reaisTxt(preco) : '') + '</a>';
}
async function paginaCategoria(env, slug) {
  const base = siteLivros(env), cats = await categoriasPublicas(env, (await catalogoPublico(env)).livros), h = Object.assign({ 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' }, HTML_HEADERS);
  const lista = (l) => '<ul>' + l.map((c) => '<li><a href="/categorias/' + c.slug + '">' + escHtml(c.nome) + '</a> (' + c.livros.length + (c.livros.length > 1 ? ' livros' : ' livro') + ')</li>').join('') + '</ul>';
  if (!slug) {
    if (!cats.length) return paginaNaoEncontrada(base, { titulo: 'Nenhuma categoria ainda', texto: 'As categorias aparecem aqui quando tiverem livros.' });
    return new Response(molduraBlog(env, { aba: 'categorias', titulo: 'Categorias de livros | ' + NOME_LOJA, desc: 'Encontre livros por categoria na Soluções Omega: ' + cats.map((c) => c.nome).join(', ').slice(0, 100) + '.', url: base + '/categorias', ld: [migalhasLd(base, [['Livros', '/'], ['Categorias', '/categorias']])] },
      '<h1>Categorias de livros</h1><p class="dt">Escolha um assunto para ver os livros.</p>' + lista(cats)), { headers: h });
  }
  const c = cats.find((x) => x.slug === slug); if (!c) return paginaNaoEncontrada(base, { titulo: 'Categoria não encontrada', texto: 'Esta categoria não tem livros no momento.' });
  const url = base + '/categorias/' + c.slug, outras = cats.filter((x) => x !== c), n = c.livros.length;
  const desc = n + (n > 1 ? ' livros' : ' livro') + ' de ' + c.nome + ' na Soluções Omega: ' + c.livros.slice(0, 3).map((x) => x.livro.titulo).join(', ').slice(0, 90) + '. Compre online.';
  return new Response(molduraBlog(env, { aba: 'categorias', titulo: 'Livros de ' + c.nome + ' | ' + NOME_LOJA, desc, url, imagem: imagemPublica(c.livros[0].livro.capa, base), ld: [migalhasLd(base, [['Livros', '/'], ['Categorias', '/categorias'], [c.nome, '/categorias/' + c.slug]]),
    { '@context': 'https://schema.org', '@type': 'ItemList', name: 'Livros de ' + c.nome, itemListElement: c.livros.map((x, i) => ({ '@type': 'ListItem', position: i + 1, url: base + '/livros/' + x.livro.slug })) }] },
    '<h1>Livros de ' + escHtml(c.nome) + '</h1><p class="dt">' + n + (n > 1 ? ' livros' : ' livro') + ' nesta categoria.</p><div class="lv">' + c.livros.map((x) => cartaoLivro(x, base)).join('') + '</div>' +
    (outras.length ? '<section class="sc"><h2>Outras categorias</h2>' + lista(outras) + '</section>' : '')), { headers: h });
}
function paginaVale(env) {
  const base = siteLivros(env), b = (v) => '<a class="bt" href="/livros?vale=' + v + '">R$ ' + v + '</a>';
  const desc = 'Dê um livro de presente e deixe a pessoa escolher. Vale-presente de R$ 10 a R$ 200, com código enviado por e-mail depois do pagamento.';
  return new Response(molduraBlog(env, { aba: 'vale', titulo: 'Vale-presente de livros | ' + NOME_LOJA, desc, url: base + '/vale-presente', ld: [migalhasLd(base, [['Livros', '/'], ['Vale-presente', '/vale-presente']])] },
    '<article><h1>Vale-presente de livros</h1><p class="dt">Dê um livro de presente e deixe a pessoa escolher.</p><h2>Escolha o valor</h2><p class="bts">' + [30, 50, 100, 200].map(b).join('') + '</p><p>Prefere outro valor? Na próxima tela você pode digitar de R$ 10 a R$ 200.</p>' +
    '<h2>Como funciona</h2><ol><li>Escolha o valor e, se quiser, escreva o nome, o e-mail e uma mensagem para quem vai receber.</li><li>Pague com uma das formas disponíveis na loja.</li><li>Assim que o pagamento é aprovado, o código chega por e-mail.</li><li>Quem recebeu escolhe os livros e digita o código no carrinho.</li></ol>' +
    '<h2>Dúvidas comuns</h2><h3>Vale para qual livro?</h3><p>Para qualquer livro da loja.</p><h3>E se a compra for menor que o valor do vale?</h3><p>O saldo continua no mesmo código, para usar em outra compra.</p><h3>Posso mandar direto para a pessoa?</h3><p>Sim. Informe o e-mail dela na compra. Se deixar em branco, o código vai só para você.</p>' +
    '<p><a href="/livros">Ver os livros da loja</a> · <a href="/categorias">Ver por categoria</a></p></article>'), { headers: Object.assign({ 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' }, HTML_HEADERS) });
}
// Serviços: uma página por categoria que tem prestador aprovado, em servicos.<dominio>/servicos/<categoria>.
const SITE_SERVICOS = 'https://servicos.solucoesomega.com.br';
async function categoriasServicos(env) {
  const rs = await env.DB.prepare("SELECT dados FROM contas WHERE status = 'ativo'").all(), titulos = await titulosCategorias(env), ocultos = await lerConfigObj(env, 'ocultos') || [];
  const cats = titulos.map((t) => ({ slug: slugify(t), nome: t, itens: [] })), achar = (n) => cats.find((c) => norm(c.nome) === norm(n));
  rs.results.map((x) => JSON.parse(x.dados)).filter((u) => u.tipo === 'prestador' || u.tipo === 'ambos').forEach((bruto) => {
    const u = vitrine(bruto, titulos), c = u.cadastro, pf = u.perfil || {}, nome = pf.nome || c.businessName || c.authorName || u.nome, lugar = (cid) => [cid || c.city, c.uf].filter(Boolean).join('/'), com = new Set();
    u.servicos.forEach((s) => { const k = achar(s.cat); if (!k || ocultos.includes('servico:' + s.titulo)) return; com.add(k); k.itens.push({ nome, titulo: s.titulo, desc: s.desc, preco: s.preco, lugar: lugar(s.cidade), whats: s.whats || u.whats }); });
    (c.categorias || []).forEach((n) => { const k = achar(n); if (!k || com.has(k)) return; com.add(k); k.itens.push({ nome, titulo: (c.especialidades || []).join(', '), desc: pf.bio || c.bio || u.desc, preco: '', lugar: lugar(''), whats: pf.whats || u.whats }); });
  });
  return cats.filter((c, i) => c.itens.length && cats.findIndex((x) => x.slug === c.slug) === i);
}
async function paginaServicos(env, slug) {
  const cats = await categoriasServicos(env), h = Object.assign({ 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' }, HTML_HEADERS);
  const lista = (l) => '<ul>' + l.map((c) => '<li><a href="/servicos/' + c.slug + '">' + escHtml(c.nome) + '</a></li>').join('') + '</ul>', c = slug && cats.find((x) => x.slug === slug);
  if (slug ? !c : !cats.length) return paginaNaoEncontrada(siteLivros(env), { titulo: 'Categoria não encontrada', texto: 'Esta categoria não tem prestadores no momento.', link: [SITE_SERVICOS + '/', 'Ver o site de serviços'] });
  if (!slug) return new Response(molduraBlog(env, { servicos: true, aba: 'servicos', titulo: 'Serviços por categoria | Soluções Omega', desc: 'Encontre prestadores aprovados pela Soluções Omega em ' + cats.map((x) => x.nome).join(', ').slice(0, 95) + '.', url: SITE_SERVICOS + '/servicos', ld: [migalhasLd(SITE_SERVICOS, [['Início', '/'], ['Serviços', '/servicos']])] },
    '<h1>Serviços por categoria</h1><p class="dt">Escolha o que você precisa para ver os prestadores.</p>' + lista(cats)), { headers: h });
  const outras = cats.filter((x) => x !== c), nomes = [...new Set(c.itens.map((i) => i.nome))], corta = (t) => { t = textoPuro(t); return t.length > 260 ? t.slice(0, 259).replace(/\s+\S*$/, '') + '…' : t; };
  const zap = (i) => { const w = soNum(i.whats); return w.length < 10 ? '' : '<p><a class="bt" rel="noopener nofollow" target="_blank" href="https://wa.me/' + (w.length <= 11 ? '55' : '') + w + '?text=' + encodeURIComponent('Olá ' + i.nome + ', vi seu perfil na Soluções Omega!') + '">Falar no WhatsApp</a></p>'; };
  return new Response(molduraBlog(env, { servicos: true, aba: 'servicos', titulo: c.nome + ': prestadores | Soluções Omega', desc: c.nome + ' na Soluções Omega: ' + nomes.slice(0, 3).join(', ').slice(0, 90) + '. Veja os serviços e fale direto com o prestador.', url: SITE_SERVICOS + '/servicos/' + c.slug, ld: [migalhasLd(SITE_SERVICOS, [['Início', '/'], ['Serviços', '/servicos'], [c.nome, '/servicos/' + c.slug]])] },
    '<h1>' + escHtml(c.nome) + '</h1><p class="dt">Prestadores aprovados pela Soluções Omega.</p>' + c.itens.map((i) => '<section class="sc"><h2>' + escHtml(i.titulo || i.nome) + '</h2><p><strong>' + escHtml(i.nome) + '</strong>' + (i.lugar ? ' · ' + escHtml(i.lugar) : '') + (i.preco ? ' · ' + escHtml(i.preco) : '') + '</p>' + (i.desc ? '<p>' + escHtml(corta(i.desc)) + '</p>' : '') + zap(i) + '</section>').join('') +
    (outras.length ? '<section class="sc"><h2>Outras categorias</h2>' + lista(outras) + '</section>' : '')), { headers: h });
}
// Página inicial da loja: o Worker acrescenta links prontos para categorias, autores e artigos, sem depender de JavaScript.
let memoInicio = null;
async function extrasInicio(env) {
  if (memoInicio && Date.now() - memoInicio.em < 60000) return memoInicio;
  const base = siteLivros(env), { livros, autores } = await catalogoPublico(env), cats = await categoriasPublicas(env, livros), arts = (await lerArtigos(env, true)).slice(0, 3), v = await verificacaoGoogle(env);
  const comLivro = new Set(livros.map((x) => x.autor.id)), aut = autores.filter((a) => a.slug && comLivro.has(a.id)).slice(0, 40);
  const links = (t, l) => l.length ? '<div><h3>' + t + '</h3><p>' + l.join(' · ') + '</p></div>' : '';
  const secao = '<section id="sec-descobrir" aria-label="Descubra mais"><div class="wrap">' +
    '<h2>Do nosso blog</h2>' + (arts.length ? '<div class="ds-art">' + arts.map((a) => '<a href="/blog/' + a.slug + '"><strong>' + escHtml(a.titulo) + '</strong><span>' + escHtml(resumoBlog(a)) + '</span></a>').join('') + '</div>' : '') + '<p><a href="/blog">Ver o blog</a></p>' +
    '<div class="ds-lk">' + links('Livros por categoria', cats.map((c) => '<a href="/categorias/' + c.slug + '">' + escHtml(c.nome) + '</a>')) + links('Autores', aut.map((a) => '<a href="/autores/' + a.slug + '">' + escHtml(a.nome) + '</a>')) + links('Veja também', ['<a href="/vale-presente">Vale-presente de livros</a>', '<a href="' + SITE_SERVICOS + '/servicos">Serviços por categoria</a>']) + '</div></div></section>';
  const t = 'Livros — Soluções Omega Marketplace', d = 'Um universo de livros para inspirar, aprender e transformar sua vida. Compre com segurança e receba em todo o Brasil.';
  const cabeca = (/\.html$/.test(v) || !v ? '' : '<meta name="google-site-verification" content="' + escHtml(v) + '">') + '<meta property="og:locale" content="pt_BR"><meta property="og:type" content="website"><meta property="og:site_name" content="' + NOME_LOJA + '"><meta property="og:title" content="' + t + '"><meta property="og:description" content="' + d + '"><meta property="og:url" content="' + base + '/"><meta property="og:image" content="' + base + '/assets/img/logo-livros.png">' +
    jsonLd({ '@context': 'https://schema.org', '@type': 'WebSite', name: NOME_LOJA, url: base + '/', inLanguage: 'pt-BR' });
  return memoInicio = { em: Date.now(), secao, cabeca, marca: (await sha(secao + cabeca)).slice(0, 12) };
}
async function paginaInicio(req, env, url) {
  const alvo = new URL('/livros' + url.search, url), h = new Headers(req.headers), tinha = h.get('If-None-Match') || ''; h.delete('If-None-Match'); h.delete('If-Modified-Since');
  let x; try { x = await extrasInicio(env); } catch (e) { console.error('página inicial', e && e.stack || e); return env.ASSETS.fetch(new Request(alvo, req)); }
  const res = await env.ASSETS.fetch(new Request(alvo, { method: req.method, headers: h }));
  if (res.status !== 200) return res;
  // A etiqueta de versão junta a do arquivo com a do conteúdo acrescentado: o navegador só baixa de novo se algo mudou.
  const et = (res.headers.get('ETag') || '').replace(/^W\/|"/g, ''), nova = et ? 'W/"' + et + '-' + x.marca + '"' : '', cab = new Headers(res.headers);
  cab.delete('ETag'); cab.delete('Last-Modified'); cab.delete('Content-Length'); if (nova) cab.set('ETag', nova);
  if (nova && tinha.split(',').some((e) => e.trim() === nova)) { if (res.body) await res.body.cancel(); return new Response(null, { status: 304, headers: cab }); }
  return new HTMLRewriter().on('head', { element(el) { el.append(x.cabeca, { html: true }); } }).on('body > footer', { element(el) { el.before(x.secao, { html: true }); } }).transform(new Response(res.body, { status: 200, headers: cab }));
}
// ADM > Avaliações e Google: aceita a etiqueta <meta> inteira, só o código ou o nome do arquivo google....html.
async function verificacaoGoogle(env) { const d = await lerConfigObj(env, 'google'); return (d && d.verificacao) || ''; }
function lerVerificacao(v) {
  v = String(v || '').trim(); if (!v) return '';
  if (/^google-site-verification=/i.test(v)) throw new Falha('Este é o código do tipo DNS. Ele vai no Cloudflare, em DNS > Records, como registro TXT, e não aqui.');
  const m = /content\s*=\s*["']([^"']+)["']/i.exec(v), c = (m ? m[1] : v).trim();
  if (/^google[a-z0-9]{8,40}\.html$/.test(c) || /^[\w-]{20,100}$/.test(c)) return c;
  throw new Falha('Não reconheci o código. Copie no Search Console a etiqueta HTML inteira, que começa com <meta name="google-site-verification".');
}
async function rotaSeo(req, env, url) {
  const p = url.pathname.replace(/\/+$/, ''), host = (url.hostname || '').toLowerCase(), servicos = host.startsWith('servicos.');
  const categoria = /^\/categorias(?:\/([a-z0-9-]+))?$/.exec(p), vale = p === '/vale-presente', inicio = p === '/livros' || (p === '' && host.startsWith('livros.')), prova = /^\/google[a-z0-9]{8,40}\.html$/.test(p), serv = /^\/servicos(?:\/([a-z0-9-]+))?$/.exec(p);
  const pagina = /^\/(livros|autores)\/([a-z0-9-]+)$/.exec(p);
  const xml = ['/feed-meta.xml', '/catalogo-meta.xml', '/sitemap.xml', '/robots.txt'].includes(p);
  const blog = /^\/blog(\/[a-z0-9-]+)?$/.test(p);
  if (!pagina && !xml && !blog && !categoria && !vale && !inicio && !prova && !serv) return null;
  if (!env.DB) return null;
  // As páginas da livraria moram em um endereço só.
  if (servicos && (pagina || categoria || vale || inicio)) return Response.redirect(siteLivros(env) + (inicio ? '/' : p) + url.search, 301);
  if (inicio && !['GET', 'HEAD'].includes(req.method)) return null;
  if (serv && host.startsWith('livros.')) return Response.redirect(SITE_SERVICOS + p, 301);
  await garantirSchema(env);
  if (serv) return paginaServicos(env, serv[1] || '');
  if (inicio) return paginaInicio(req, env, url);
  if (categoria) return paginaCategoria(env, categoria[1] || '');
  if (vale) return paginaVale(env);
  if (prova) { const v = await verificacaoGoogle(env); return p === '/' + v ? new Response('google-site-verification: ' + v, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }) : null; }
  if (blog) return rotaBlog(env, url, p);
  if (p === '/catalogo-meta.xml') return Response.redirect(siteLivros(env) + '/feed-meta.xml', 301);
  if (p === '/feed-meta.xml') return new Response(await feedMeta(env), { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
  if (p === '/sitemap.xml') return new Response(servicos ? await sitemapServicos(env) : await sitemap(env), { headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
  if (p === '/robots.txt') return new Response('User-agent: *\nAllow: /\n' + API_ABERTA.map((x) => 'Allow: ' + x + '\n').join('') + 'Disallow: /api/\n\nSitemap: ' + (servicos ? SITE_SERVICOS : siteLivros(env)) + '/sitemap.xml\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  if (pagina[1] === 'livros') return paginaLivroHtml(req, env, pagina[2]);
  return paginaAutorHtml(req, env, pagina[2]);
}
async function novoAvisoEstoque(req, env) {
  await limitar(env, 'avisoest:' + ip(req), 10, 3600, 'Muitos pedidos a partir desta conexão. Tente mais tarde.');
  const b = await corpo(req), a = b.aviso || {};
  const email = limpaEmail(a.email), whats = texto(a.whats, 30).replace(/\D/g, '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && whats.length < 10) throw new Falha('Informe um e-mail ou um WhatsApp com DDD.');
  const livroId = texto(a.livroId, 80), livroTitulo = texto(a.livroTitulo, 200);
  if (!livroId) throw new Falha('Livro não encontrado.');
  const item = { id: 'av_' + rand(8), livroId, livroTitulo, email: /@/.test(email) ? email : '', whats, nome: texto(a.nome, 120), criado: agora(), avisado: false };
  await env.DB.prepare('INSERT INTO avisos_estoque (id, dados, criado) VALUES (?, ?, ?)').bind(item.id, JSON.stringify(item), item.criado).run();
  return json({ ok: true, mensagem: 'Pronto! Avisaremos por ' + (item.email ? 'e-mail' : 'WhatsApp') + ' assim que o livro voltar ao estoque.' }, 201);
}
async function novaCarta(req, env) {
  await limitar(env, 'carta:' + ip(req), 20, 3600, 'Muitas cartas a partir desta conexão. Tente mais tarde.');
  const b = await corpo(req), c = b.carta || {};
  const carta = { id: 'c_' + rand(8), autor: texto(c.autor, 200), livro: texto(c.livro, 200), nome: texto(c.nome, 120), texto: texto(c.texto, 5000), data: texto(c.data, 30), lida: false };
  if (!carta.nome || carta.texto.length < 20) throw new Falha('Carta incompleta.');
  await env.DB.prepare('INSERT INTO cartas (id, dados, criado) VALUES (?, ?, ?)').bind(carta.id, JSON.stringify(carta), agora()).run();
  return json({ carta }, 201);
}

function nomesDoAutor(u) {
  const c = u.cadastro || {}, p = u.perfil || {};
  return [u.nome, c.businessName, c.authorName, p.nome].filter(Boolean).map(norm);
}
async function cartasDoAutor(env, u) {
  const nomes = nomesDoAutor(u);
  const rs = await env.DB.prepare('SELECT dados FROM cartas ORDER BY criado').all();
  return rs.results.map((x) => JSON.parse(x.dados)).filter((c) => nomes.includes(norm(c.autor)));
}
async function marcarCarta(req, env, conta, id) {
  const row = await env.DB.prepare('SELECT dados FROM cartas WHERE id = ?').bind(id).first();
  if (!row) throw new Falha('Carta não encontrada.', 404);
  const c = JSON.parse(row.dados);
  if (!nomesDoAutor(conta).includes(norm(c.autor))) throw new Falha('Esta carta não é sua.', 403);
  const b = await corpo(req); c.lida = !!(b.item && b.item.lida);
  await env.DB.prepare('UPDATE cartas SET dados = ? WHERE id = ?').bind(JSON.stringify(c), id).run();
  return json({ item: c });
}

// ---------------------------------------------------------------- admin
// Dois jeitos de entrar no Painel ADM: e-mail e senha (cada pessoa com o seu) ou a chave ADMIN_KEY, que cria o
// primeiro administrador e serve de reserva se ninguém lembrar a senha.
const ADM_HORAS = 12, ADM_DIAS = 30;
async function admDaSessao(req, env) {
  const k = bearer(req); if (!k) return null;
  if (env.ADMIN_KEY && igual(k, env.ADMIN_KEY)) return { id: 'chave', nome: 'Administração', email: '' };
  if (!/^[a-f0-9]{64}$/.test(k)) return null;
  return await env.DB.prepare('SELECT a.id, a.nome, a.email FROM sessoes_adm s JOIN administradores a ON a.id = s.adm_id WHERE s.token = ? AND s.expira > ?').bind(await sha(k), Date.now()).first() || null;
}
async function exigirAdmin(req, env) {
  const a = await admDaSessao(req, env); if (a) return a;
  if (!env.ADMIN_KEY) throw new Falha('Defina o segredo ADMIN_KEY no Worker para usar o Painel ADM.', 503);
  throw new Falha('Seu acesso ao Painel ADM terminou. Entre de novo.', 401);
}
async function entrarAdm(req, env) {
  const b = await corpo(req), email = limpaEmail(b.email), porEmail = 'adm:' + ip(req) + ':' + email, muitas = 'Muitas tentativas. Aguarde 15 minutos e tente de novo.';
  await limitar(env, 'adm-ip:' + ip(req), 40, 900, muitas); await limitar(env, porEmail, 8, 900, muitas);
  const a = await env.DB.prepare('SELECT id, nome, email, pwd FROM administradores WHERE email = ?').bind(email).first();
  if (!a || !(await conferirSenha(env, a, String(b.senha || '')))) throw new Falha('E-mail ou senha incorretos.', 401);
  const token = rand(32);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM tentativas WHERE chave = ?').bind(porEmail),
    env.DB.prepare('DELETE FROM sessoes_adm WHERE expira < ?').bind(Date.now()),
    env.DB.prepare('INSERT INTO sessoes_adm (token, adm_id, expira) VALUES (?, ?, ?)').bind(await sha(token), a.id, Date.now() + (b.manter ? ADM_DIAS * 864e5 : ADM_HORAS * 36e5)),
    env.DB.prepare('UPDATE administradores SET ultimo = ? WHERE id = ?').bind(agora(), a.id)
  ]);
  return json({ token, eu: { id: a.id, nome: a.nome, email: a.email } });
}
async function listarAdms(env, adm) {
  const rs = await env.DB.prepare('SELECT id, nome, email, criado, ultimo FROM administradores ORDER BY nome').all();
  return json({ eu: adm, lista: rs.results });
}
function senhaForte(s) { const v = String(s || ''); if (v.length < 8) throw new Falha('A senha precisa ter pelo menos 8 caracteres.'); return v; }
async function criarAdm(req, env) {
  const b = await corpo(req), email = limpaEmail(b.email), nome = texto(b.nome, 80).trim();
  if (!nome) throw new Falha('Informe o nome.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Falha('Informe um e-mail válido.');
  const pwd = await hashNovo(senhaForte(b.senha));
  if (await env.DB.prepare('SELECT 1 FROM administradores WHERE email = ?').bind(email).first()) throw new Falha('Este e-mail já é de um administrador.', 409);
  const id = 'adm_' + rand(8);
  await env.DB.prepare('INSERT INTO administradores (id, email, nome, pwd, criado) VALUES (?, ?, ?, ?, ?)').bind(id, email, nome, pwd, agora()).run();
  return json({ ok: true, id }, 201);
}
async function senhaAdm(req, env, id) {
  const b = await corpo(req), pwd = await hashNovo(senhaForte(b.senha));
  const g = await env.DB.prepare('UPDATE administradores SET pwd = ? WHERE id = ?').bind(pwd, id).run();
  if (g.meta && g.meta.changes === 0) throw new Falha('Administrador não encontrado.', 404);
  // Senha trocada derruba os outros acessos dessa pessoa; quem está trocando a própria senha continua.
  await env.DB.prepare('DELETE FROM sessoes_adm WHERE adm_id = ? AND token <> ?').bind(id, await sha(bearer(req))).run();
  return json({ ok: true });
}
async function excluirAdm(env, adm, id) {
  if (adm.id === id) throw new Falha('Você não pode remover o seu próprio acesso. Peça a outro administrador.', 409);
  await env.DB.batch([env.DB.prepare('DELETE FROM sessoes_adm WHERE adm_id = ?').bind(id), env.DB.prepare('DELETE FROM administradores WHERE id = ?').bind(id)]);
  return json({ ok: true });
}
// ---------------------------------------------------------------- vales presente
// Codigo legivel: sem letras que se confundem (O/0, I/1), em grupos de 4.
const ALFA_VALE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function novoCodigoVale() {
  const b = crypto.getRandomValues(new Uint8Array(12));
  let t = '';
  for (let i = 0; i < 12; i++) { t += ALFA_VALE[b[i] % ALFA_VALE.length]; if (i % 4 === 3 && i < 11) t += '-'; }
  return t;
}
async function lerVale(env, codigo) {
  const row = await env.DB.prepare('SELECT dados FROM vales WHERE codigo = ?').bind(codigo).first();
  if (!row) return null;
  try { return JSON.parse(row.dados); } catch (e) { return null; }
}
async function gravarVale(env, v) {
  await env.DB.prepare('INSERT INTO vales (codigo, dados, criado) VALUES (?, ?, ?) ON CONFLICT(codigo) DO UPDATE SET dados = excluded.dados')
    .bind(v.codigo, JSON.stringify(v), v.criado || agora()).run();
}
// Diz por que um vale nao pode ser usado, ou null se estiver tudo certo.
function impedimentoVale(v) {
  if (!v) return 'Vale presente não encontrado. Confira o código.';
  if (v.status === 'cancelado') return 'Este vale presente foi cancelado.';
  if (v.status === 'pendente') return 'Este vale ainda não foi liberado: o pagamento da compra não foi confirmado.';
  if (v.status !== 'ativo') return 'Este vale presente não está disponível.';
  if (Number(v.saldo) <= 0) return 'Este vale presente já foi usado por inteiro.';
  if (v.validade && v.validade < agora().slice(0, 10)) return 'Este vale presente venceu em ' + v.validade.split('-').reverse().join('/') + '.';
  return null;
}
async function validarVale(req, env) {
  await limitar(env, 'vale:' + ip(req), 20, 600, 'Muitas tentativas de vale. Aguarde alguns minutos.');
  const b = await corpo(req);
  const codigo = String(b.codigo || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(.{4})(?=.)/g, '$1-');
  if (codigo.length < 4) throw new Falha('Informe o código do vale presente.', 400);
  const v = await lerVale(env, codigo);
  const erro = impedimentoVale(v);
  if (erro) return json({ ok: false, erro });
  return json({ ok: true, codigo: v.codigo, saldo: Number(v.saldo), validade: v.validade || '', de: v.de || '' });
}
// Abate do vale o que foi usado no pedido. Chamada só pelo servidor, ao gravar o pedido.
// Pagamento confirmado: libera os vales comprados e manda o código por e-mail a quem comprou e a quem vai receber.
async function ativarVales(env, p) {
  const novos = [];
  for (const cod of Array.isArray(p.valesGerados) ? p.valesGerados : []) { const v = await lerVale(env, cod); if (v && v.status === 'pendente') { v.status = 'ativo'; await gravarVale(env, v); novos.push(v); } }
  const comprador = limpaEmail((p.cliente && p.cliente.email) || p.leitorEmail);
  const bloco = (v) => '<div style="border:2px dashed #f5b800;border-radius:12px;padding:16px;margin:14px 0;text-align:center"><div>Vale de <strong>R$ ' + Number(v.valor).toFixed(2).replace('.', ',') + '</strong>' + (v.para ? ' para ' + escHtml(v.para) : '') + '</div><div style="font-size:24px;font-weight:bold;letter-spacing:2px;margin-top:6px">' + escHtml(v.codigo) + '</div></div>';
  const como = '<p>Para usar, escolha os livros e digite o código no campo "Tenho um vale presente" do carrinho.</p>', botao = { texto: 'Escolher livros', link: siteLivros(env) + '/livros.html' };
  try { if (novos.length && comprador) await enviarEmail(env, comprador, 'Seu vale presente do pedido ' + p.id, emailPadrao(env, 'Seu vale presente está pronto 🎁', '<p>Recebemos o pagamento do pedido ' + escHtml(p.id) + '.</p>' + novos.map(bloco).join('') + como, botao)); } catch (e) { console.error('email vale', e); }
  for (const v of novos) {
    const para = limpaEmail(v.email); if (!para || para === comprador) continue;
    try { await enviarEmail(env, para, 'Você ganhou um vale presente de livros', emailPadrao(env, 'Você ganhou um vale presente 🎁', '<p>' + (v.para ? 'Olá, ' + escHtml(v.para) + '! ' : '') + (v.de ? escHtml(v.de) + ' enviou' : 'Você recebeu') + ' um vale presente da Soluções Omega Livros.</p>' + (v.mensagem ? '<p><em>' + escHtml(v.mensagem) + '</em></p>' : '') + bloco(v) + como, botao)); } catch (e) { console.error('email vale', e); }
  }
}
async function abaterVale(env, codigo, valor, pedidoId) {
  const v = await lerVale(env, codigo);
  if (impedimentoVale(v)) return 0;
  const usado = Math.min(Number(v.saldo), Number(valor) || 0);
  if (usado <= 0) return 0;
  v.saldo = Math.round((Number(v.saldo) - usado) * 100) / 100;
  v.usos = (v.usos || []).concat([{ pedido: pedidoId, valor: usado, em: agora() }]).slice(-50);
  if (v.saldo <= 0) { v.status = 'usado'; v.usadoEm = agora(); }
  await gravarVale(env, v);
  return usado;
}
async function adminListarVales(env) {
  const r = await env.DB.prepare('SELECT dados FROM vales ORDER BY criado DESC LIMIT 500').all();
  return json({ vales: r.results.map((x) => JSON.parse(x.dados)) });
}
async function adminCriarVale(req, env) {
  const b = await corpo(req);
  const valor = Math.round((Number(b.valor) || 0) * 100) / 100;
  if (!(valor > 0)) throw new Falha('Informe um valor maior que zero.', 400);
  if (valor > 5000) throw new Falha('Valor máximo por vale: R$ 5.000,00.', 400);
  const txt = (x, n) => String(x == null ? '' : x).trim().slice(0, n);
  const v = {
    codigo: novoCodigoVale(), valor: valor, saldo: valor,
    status: 'ativo', origem: 'admin', criado: agora(),
    validade: /^\d{4}-\d{2}-\d{2}$/.test(b.validade || '') ? b.validade : '',
    de: txt(b.de, 80), para: txt(b.para, 80), email: txt(b.email, 120),
    mensagem: txt(b.mensagem, 300), nota: txt(b.nota, 160), usos: []
  };
  await gravarVale(env, v);
  return json({ ok: true, vale: v });
}
async function adminMudarVale(req, env, codigo) {
  const b = await corpo(req), v = await lerVale(env, codigo);
  if (!v) throw new Falha('Vale não encontrado.', 404);
  if (b.status && ['ativo', 'cancelado', 'pendente'].includes(b.status)) v.status = b.status;
  if (b.validade !== undefined) v.validade = /^\d{4}-\d{2}-\d{2}$/.test(b.validade || '') ? b.validade : '';
  if (b.nota !== undefined) v.nota = String(b.nota || '').trim().slice(0, 160);
  await gravarVale(env, v);
  return json({ ok: true, vale: v });
}

// ---------------------------------------------------------------- cupons de desconto
// Criados no Painel ADM. Descontam só dos livros (não do frete nem da compra de vale presente).
function codigoCupom(c) { return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20); }
async function lerCupom(env, codigo) {
  const row = await env.DB.prepare('SELECT dados FROM cupons WHERE codigo = ?').bind(codigo).first();
  return row ? JSON.parse(row.dados) : null;
}
function hojeBrasil() { return new Date(Date.now() - 3 * 36e5).toISOString().slice(0, 10); }
// Usos = pedidos pagos + pedidos aguardando pagamento feitos nas últimas 24 horas. Carrinho abandonado não gasta o cupom.
async function usosCupom(env, codigo) {
  const rs = await env.DB.prepare('SELECT dados FROM pedidos WHERE instr(dados, ?) > 0').bind('"cupom":{"codigo":"' + codigo + '"').all();
  const limite = new Date(Date.now() - 864e5).toISOString();
  return rs.results.map((x) => JSON.parse(x.dados)).filter((p) => p.status !== 'cancelado' && (p.status !== 'aguardando_pagamento' || String(p.criadoEm || '') > limite));
}
function impedimentoCupom(c, usos) {
  if (!c) return 'Cupom não encontrado. Confira o código.';
  if (c.status !== 'ativo') return 'Este cupom não está mais ativo.';
  if (c.validade && c.validade < hojeBrasil()) return 'Este cupom venceu em ' + c.validade.split('-').reverse().join('/') + '.';
  if (c.limite > 0 && usos.length >= c.limite) return 'Este cupom já atingiu o limite de usos.';
  return null;
}
// No máximo 90% dos livros e sempre sobrando R$ 1,00: a InfinitePay não aceita cobrança menor. A mesma conta está em livros.html.
// Alcance do cupom: site todo (sem alvo), alguns autores (ids "autor") ou alguns livros (ids "autor|livro").
function noAlvo(alvo, autorId, livroId) { return !alvo || !alvo.ids || !alvo.ids.length || alvo.ids.includes(alvo.modo === 'livro' ? autorId + '|' + livroId : String(autorId)); }
function textoAlvo(alvo) { if (!alvo || !alvo.nomes || !alvo.nomes.length) return ''; const n = alvo.nomes, t = n.slice(0, 3).join(', ') + (n.length > 3 ? ' e mais ' + (n.length - 3) : ''); return (alvo.modo === 'livro' ? 'só para ' : 'só para livros de ') + t; }
async function montarAlvo(env, b) {
  const modo = b.alvo && ['autor', 'livro'].includes(b.alvo.modo) ? b.alvo.modo : ''; if (!modo) return null;
  const ids = [...new Set((Array.isArray(b.alvo.ids) ? b.alvo.ids : []).map(String))].slice(0, 200), ok = [], nomes = [], contas = {};
  for (const x of ids) {
    const [aid, lid] = x.split('|');
    if (!(aid in contas)) { const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(aid).first(); contas[aid] = row ? JSON.parse(row.dados) : null; }
    const u = contas[aid]; if (!u) continue;
    if (modo === 'autor') { ok.push(aid); nomes.push(texto((u.perfil && u.perfil.nome) || u.nome, 80)); }
    else { const l = (u.livros || []).find((y) => y.id === lid); if (l) { ok.push(aid + '|' + lid); nomes.push(texto(l.titulo, 80)); } }
  }
  if (!ok.length) throw new Falha(modo === 'autor' ? 'Escolha pelo menos um autor para este cupom.' : 'Escolha pelo menos um livro para este cupom.');
  return { modo, ids: ok, nomes };
}
// Cupom marcado para aparecer na faixa do topo da loja.
async function promocaoDoSite(env) {
  const rs = await env.DB.prepare('SELECT dados FROM cupons ORDER BY criado DESC LIMIT 300').all();
  for (const x of rs.results) {
    const c = JSON.parse(x.dados); if (!c.divulgar || impedimentoCupom(c, c.limite > 0 ? await usosCupom(env, c.codigo) : [])) continue;
    return json({ promocao: { codigo: c.codigo, tipo: c.tipo, valor: c.valor, minimo: c.minimo || 0, validade: c.validade || '', alvo: textoAlvo(c.alvo) } });
  }
  return json({ promocao: null });
}
function descontoDoCupom(c, base) {
  const d = c.tipo === 'pct' ? base * c.valor / 100 : c.valor;
  return Math.max(0, centavos(Math.min(d, base * 0.9, base - 1)));
}
async function validarCupom(req, env) {
  await limitar(env, 'cupom:' + ip(req), 20, 600, 'Muitas tentativas de cupom. Aguarde alguns minutos.');
  const b = await corpo(req), codigo = codigoCupom(b.codigo);
  if (codigo.length < 3) throw new Falha('Informe o código do cupom.', 400);
  const c = await lerCupom(env, codigo);
  const erro = impedimentoCupom(c, c && c.limite > 0 ? await usosCupom(env, codigo) : []);
  if (erro) return json({ ok: false, erro });
  return json({ ok: true, codigo: c.codigo, tipo: c.tipo, valor: c.valor, minimo: c.minimo || 0, umPorCliente: !!c.umPorCliente, alvo: c.alvo ? { modo: c.alvo.modo, ids: c.alvo.ids, texto: textoAlvo(c.alvo) } : null });
}
async function cupomDoPedido(env, p) {
  const sair = (m) => { throw new Falha(m + ' Remova o cupom no carrinho para continuar.'); };
  const codigo = codigoCupom(p.cupom.codigo), c = await lerCupom(env, codigo);
  const usos = c ? await usosCupom(env, codigo) : [];
  const erro = impedimentoCupom(c, usos);
  if (erro) sair(erro);
  if (c.umPorCliente) {
    const email = limpaEmail(p.cliente.email), cpf = soNum(p.cliente.cpf);
    if (usos.some((x) => x.cliente && ((email && limpaEmail(x.cliente.email) === email) || (cpf && soNum(x.cliente.cpf) === cpf)))) sair('Você já usou este cupom.');
  }
  const contas = {}; let base = 0;
  for (const i of p.itens) {
    if (!i || i.tipo === 'vale' || !i.autorId || !noAlvo(c.alvo, i.autorId, i.livroId)) continue;
    if (!(i.autorId in contas)) { const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(i.autorId).first(); contas[i.autorId] = row ? JSON.parse(row.dados) : {}; }
    const l = (contas[i.autorId].livros || []).find((x) => x.id === i.livroId); if (!l) continue;
    const f = l.formatos && l.formatos[i.formato || l.formato || 'fisico'];
    base += (f && Number(f.preco) > 0 ? Number(f.preco) : Number(l.preco) || 0) * Math.max(1, Math.min(999, parseInt(i.qty, 10) || 1));
  }
  base = centavos(base);
  if (c.alvo && !(base > 0)) sair('Este cupom vale ' + textoAlvo(c.alvo) + '.');
  if (c.minimo > 0 && base < c.minimo) sair('Este cupom vale para compras a partir de R$ ' + c.minimo.toFixed(2).replace('.', ',') + ' em livros.');
  const desconto = descontoDoCupom(c, base);
  if (!(desconto > 0)) sair('Este cupom não se aplica a esta compra.');
  return { codigo: c.codigo, tipo: c.tipo, valor: c.valor, base, desconto, pagoPor: c.pagoPor, alvo: c.alvo ? { modo: c.alvo.modo, ids: c.alvo.ids } : null, alvoTexto: textoAlvo(c.alvo) };   // "codigo" vem primeiro: usosCupom procura por ele
}
function fatorCupomAutor(p, autorId, livroId) { const c = p.cupom; return c && c.pagoPor === 'autor' && c.base > 0 && noAlvo(c.alvo, autorId, livroId) ? 1 - c.desconto / c.base : 1; }
async function adminListarCupons(env) {
  const r = await env.DB.prepare('SELECT dados FROM cupons ORDER BY criado DESC LIMIT 300').all();
  const ped = await env.DB.prepare('SELECT dados FROM pedidos WHERE instr(dados, ?) > 0').bind('"cupom":{"codigo":"').all();
  const n = {};
  ped.results.forEach((x) => { const p = JSON.parse(x.dados); if (!p.cupom || !PAGO_RE.test(String(p.status || '')) || p.status === 'aguardando_pagamento') return; const k = n[p.cupom.codigo] = n[p.cupom.codigo] || { usos: 0, total: 0 }; k.usos++; k.total = centavos(k.total + Number(p.cupom.desconto || 0)); });
  return json({ cupons: r.results.map((x) => { const c = JSON.parse(x.dados); return Object.assign(c, { usos: (n[c.codigo] || {}).usos || 0, descontado: (n[c.codigo] || {}).total || 0 }); }) });
}
async function adminCriarCupom(req, env) {
  const b = await corpo(req), codigo = codigoCupom(b.codigo), valor = centavos(b.valor), tipo = b.tipo === 'fixo' ? 'fixo' : 'pct';
  if (codigo.length < 3) throw new Falha('O código precisa ter de 3 a 20 letras ou números.');
  if (!(valor > 0)) throw new Falha('Informe o desconto.');
  if (tipo === 'pct' && valor > 90) throw new Falha('O desconto máximo é de 90%.');
  if (tipo === 'fixo' && valor > 5000) throw new Falha('O desconto máximo é de R$ 5.000,00.');
  if (await lerCupom(env, codigo)) throw new Falha('Já existe um cupom com o código ' + codigo + '.', 409);
  const alvo = await montarAlvo(env, b);
  const c = { codigo, tipo, valor, alvo, divulgar: !!b.divulgar, minimo: Math.max(0, centavos(b.minimo)), limite: Math.max(0, parseInt(b.limite, 10) || 0), umPorCliente: !!b.umPorCliente,
    validade: /^\d{4}-\d{2}-\d{2}$/.test(b.validade || '') ? b.validade : '', pagoPor: b.pagoPor === 'autor' ? 'autor' : 'marketplace', status: 'ativo', criado: agora() };
  await env.DB.prepare('INSERT INTO cupons (codigo, dados, criado) VALUES (?, ?, ?)').bind(codigo, JSON.stringify(c), c.criado).run();
  return json({ ok: true, cupom: c });
}
async function adminMudarCupom(req, env, codigo) {
  const b = await corpo(req), c = await lerCupom(env, codigo);
  if (!c) throw new Falha('Cupom não encontrado.', 404);
  if (['ativo', 'pausado'].includes(b.status)) c.status = b.status;
  if (typeof b.divulgar === 'boolean') c.divulgar = b.divulgar;
  await env.DB.prepare('UPDATE cupons SET dados = ? WHERE codigo = ?').bind(JSON.stringify(c), codigo).run();
  return json({ ok: true, cupom: c });
}

async function adminTudo(env, adm) {
  const [c, p, ca] = await env.DB.batch([
    env.DB.prepare('SELECT dados FROM contas ORDER BY criado'),
    env.DB.prepare('SELECT dados FROM pedidos ORDER BY criado'),
    env.DB.prepare('SELECT dados FROM cartas ORDER BY criado')
  ]);
  const pa = (r) => r.results.map((x) => JSON.parse(x.dados));
  const vl = await env.DB.prepare('SELECT dados FROM vales ORDER BY criado DESC LIMIT 500').all();
  return json({ eu: adm, contas: pa(c).map(privado), pedidos: pa(p), cartas: pa(ca), vales: pa(vl), banners: await banners(env), ocultos: await ocultos(env), catalogo: await catalogoSalvo(env) });
}
// O ADM cadastra um prestador/autor na mao (ex.: fornecedor vindo do WordPress).
async function adminCriarConta(req, env) {
  const bd = await corpo(req), d = bd.conta || {};
  const email = String(d.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Falha('Informe um e-mail válido.');
  if (!String(d.nome || '').trim()) throw new Falha('Informe o nome do cadastro.');
  if (await env.DB.prepare('SELECT 1 FROM contas WHERE email = ?').bind(email).first()) throw new Falha('Já existe um cadastro com este e-mail.', 409);
  const senha = String(bd.senha || '').trim() || ('om' + rand(8));
  if (senha.length < 6) throw new Falha('A senha precisa ter pelo menos 6 caracteres.');
  const tipo = ['prestador', 'autor', 'ambos'].includes(d.tipo) ? d.tipo : 'prestador';
  const status = ['pendente', 'ativo', 'recusado', 'bloqueado'].includes(d.status) ? d.status : 'ativo';
  const u = {
    id: 'p_' + rand(8), nome: texto(d.nome, 120), email, whats: texto(d.whats, 30), tipo,
    desc: texto(d.desc, 4000), status, autorAprovado: tipo !== 'prestador',
    createdAt: agora(), criadoPeloAdm: true,
    cadastro: d.cadastro || {}, servicos: [], livros: [], pedidos: [], perfil: d.perfil || {}, pagamento: {}, entrega: {}
  };
  const stmts = [];
  extrairMidias(env.DB, u, u.id, stmts);
  stmts.push(env.DB.prepare('INSERT INTO contas (id, email, pwd, status, dados, criado, atualizado) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(u.id, email, await hashNovo(senha), u.status, JSON.stringify(u), agora(), agora()));
  await env.DB.batch(stmts);
  return json({ conta: u, senha }, 201);
}

async function adminSalvarConta(req, env, id) {
  const b = await corpo(req), d = b.conta || {};
  const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(id).first();
  if (!row) throw new Falha('Conta não encontrada.', 404);
  const atual = JSON.parse(row.dados);
  d.id = id; d.email = atual.email; d.createdAt = atual.createdAt;
  if (!['pendente', 'ativo', 'recusado', 'bloqueado'].includes(d.status)) d.status = atual.status;
  d.avaliacoes = atual.avaliacoes || []; mesclarEstoque(atual, d); d.pedidos = mesclarPedidos(atual.pedidos, d.pedidos, false);
  const salvo = await gravarConta(env, d);
  // Aviso de aprovação: só quando a conta passa a ativa agora (não repete a cada salvamento)
  if (atual.status !== 'ativo' && salvo.status === 'ativo') { try { await emailContaAprovada(env, salvo); } catch (e) { console.error('aprovacao', e); } }
  return json({ conta: comEstoqueLido(salvo) });
}
async function adminExcluirConta(env, id) {
  const ids = (await env.DB.prepare('SELECT id FROM midias WHERE dono = ?').bind(id).all()).results.map((x) => x.id);
  const stmts = [
    env.DB.prepare('DELETE FROM contas WHERE id = ?').bind(id),
    env.DB.prepare('DELETE FROM sessoes WHERE conta_id = ?').bind(id),
    env.DB.prepare('DELETE FROM midias WHERE dono = ?').bind(id)
  ];
  ids.forEach((m) => stmts.push(env.DB.prepare('DELETE FROM midia_partes WHERE midia_id = ?').bind(m)));
  await env.DB.batch(stmts);
  return json({ ok: true });
}
async function catalogoSalvo(env) {
  const r = await env.DB.prepare("SELECT dados FROM config WHERE chave = 'catalogo'").first();
  return r ? JSON.parse(r.dados) : null;
}
async function salvarCatalogo(req, env) {
  const b = await corpo(req), t = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  let lim = null;
  if (b.dados) {
    const o = b.dados;
    lim = {
      servicos: (Array.isArray(o.servicos) ? o.servicos : []).slice(0, 80).map((c) => ({ title: t(c.title, 120), items: (Array.isArray(c.items) ? c.items : []).slice(0, 300).map((s) => ({ name: t(s.name, 160), description: t(s.description, 400), price: t(s.price, 80), icon: t(s.icon, 40) || 'briefcase' })).filter((s) => s.name) })).filter((c) => c.title),
      generos: (Array.isArray(o.generos) ? o.generos : []).slice(0, 80).map((g) => ({ key: t(g.key, 60), label: t(g.label, 120) })).filter((g) => g.key && g.label)
    };
  }
  if (lim) await env.DB.prepare('INSERT INTO config (chave, dados, atualizado) VALUES (?, ?, ?) ON CONFLICT(chave) DO UPDATE SET dados = excluded.dados, atualizado = excluded.atualizado').bind('catalogo', JSON.stringify(lim), agora()).run();
  else await env.DB.prepare("DELETE FROM config WHERE chave = 'catalogo'").run();
  return json({ dados: lim });
}
async function salvarConfig(req, env, chave) {
  if (!CONFIG_OK.includes(chave)) throw new Falha('Configuração desconhecida.', 404);
  if (chave === 'catalogo') return salvarCatalogo(req, env);
  if (chave === 'repasses') return salvarRegraRepasse(req, env);
  if (chave === 'frete') return salvarFreteLoja(req, env);
  if (chave === 'google') return salvarGoogle(req, env);
  if (chave === 'pagamento') return salvarPagamento(req, env);
  if (chave === 'envios') return salvarEnvios(req, env);
  if (chave === 'nfe') return salvarNfe(req, env);
  const b = await corpo(req), bruto = Array.isArray(b.dados) ? b.dados : [];
  // Banners são objetos (imagem + textos). "ocultos" é uma lista de textos curtos.
  const dados = chave.startsWith('banners_') ? limparBanners(bruto) : bruto.filter((x) => typeof x === 'string' && x.length < 200).slice(0, 500);
  const dono = 'config:' + chave, stmts = [];
  extrairMidias(env.DB, dados, dono, stmts);
  stmts.push(env.DB.prepare('INSERT INTO config (chave, dados, atualizado) VALUES (?, ?, ?) ON CONFLICT(chave) DO UPDATE SET dados = excluded.dados, atualizado = excluded.atualizado').bind(chave, JSON.stringify(dados), agora()));
  await env.DB.batch(stmts);
  await limparOrfas(env, dono, dados);
  return json({ dados });
}

// Copia para o banco os dados que estavam guardados em um navegador. Nunca sobrescreve o que já existe.
async function importar(req, env) {
  const b = await corpo(req), res = { contas: 0, contasExistentes: 0, pedidos: 0, cartas: 0, banners: 0 };
  for (const u of (Array.isArray(b.contas) ? b.contas : [])) {
    if (!u || !u.email || !u.id) continue;
    const email = String(u.email).trim().toLowerCase();
    if (await env.DB.prepare('SELECT 1 FROM contas WHERE email = ? OR id = ?').bind(email, u.id).first()) { res.contasExistentes++; continue; }
    const pwd = u.pwdHash ? 'legado$' + u.pwdHash : null; delete u.pwdHash; u.email = email;
    if (!['pendente', 'ativo', 'recusado', 'bloqueado'].includes(u.status)) u.status = 'pendente';
    const stmts = []; extrairMidias(env.DB, u, u.id, stmts);
    stmts.push(env.DB.prepare('INSERT INTO contas (id, email, pwd, status, dados, criado, atualizado) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(u.id, email, pwd, u.status, JSON.stringify(u), u.createdAt || agora(), agora()));
    await env.DB.batch(stmts); res.contas++;
  }
  for (const p of (Array.isArray(b.pedidos) ? b.pedidos : [])) {
    if (!p || !p.id) continue;
    const r = await env.DB.prepare('INSERT OR IGNORE INTO pedidos (id, dados, criado) VALUES (?, ?, ?)').bind(String(p.id), JSON.stringify(p), p.criadoEm || agora()).run();
    res.pedidos += r.meta.changes || 0;
  }
  for (const c of (Array.isArray(b.cartas) ? b.cartas : [])) {
    if (!c || !c.texto) continue;
    c.id = c.id || 'c_' + (await sha([c.autor, c.nome, c.texto, c.data].join('|'))).slice(0, 16);
    const r = await env.DB.prepare('INSERT OR IGNORE INTO cartas (id, dados, criado) VALUES (?, ?, ?)').bind(c.id, JSON.stringify(c), agora()).run();
    res.cartas += r.meta.changes || 0;
  }
  for (const k of ['servicos', 'livros']) {
    const lista = b.banners && Array.isArray(b.banners[k]) ? b.banners[k] : null;
    if (!lista || !lista.length) continue;
    const chave = 'banners_' + k;
    // Só não sobrescreve se já existir banner de verdade; uma lista vazia pode ser substituída.
    const atual = await env.DB.prepare('SELECT dados FROM config WHERE chave = ?').bind(chave).first();
    if (atual) { let a = []; try { a = JSON.parse(atual.dados); } catch (e) {} if (Array.isArray(a) && a.length) continue; }
    const limpa = limparBanners(lista);
    if (!limpa.length) continue;
    const stmts = []; extrairMidias(env.DB, limpa, 'config:' + chave, stmts);
    stmts.push(env.DB.prepare('INSERT INTO config (chave, dados, atualizado) VALUES (?, ?, ?) ON CONFLICT(chave) DO UPDATE SET dados = excluded.dados, atualizado = excluded.atualizado').bind(chave, JSON.stringify(limpa), agora()));
    await env.DB.batch(stmts); res.banners++;
  }
  return json(res);
}

// ---------------------------------------------------------------- arquivos (imagens, vídeos, PDFs)
// Troca cada "data:...;base64,..." grande por um endereço /api/midia/<id> e grava o arquivo no banco.
// Mantém só os campos que um banner pode ter, com tamanho limitado.
// O campo src não é cortado: pode ser um data: URI grande, que extrairMidias grava no banco.
function limparBanners(lista) {
  const txt = (v, n) => (typeof v === 'string' ? v : '').trim().slice(0, n);
  return lista
    .filter((x) => x && typeof x === 'object' && typeof x.src === 'string' && x.src.length > 0)
    .slice(0, 20)
    .map((x) => ({
      type: ['image', 'video', 'pdf'].includes(x.type) ? x.type : 'image',
      modo: ['ambos', 'computador', 'celular'].includes(x.modo) ? x.modo : 'ambos',
      src: x.src,
      srcMob: typeof x.srcMob === 'string' ? x.srcMob : '',
      name: txt(x.name, 160),
      title: txt(x.title, 120),
      eyebrow: txt(x.eyebrow, 80),
      headline: txt(x.headline, 160),
      sub: txt(x.sub, 300),
      ctaText: txt(x.ctaText, 60),
      ctaLink: txt(x.ctaLink, 400)
    }));
}

// Campos cujo arquivo só pode ser lido com chave de leitura (o livro inteiro).
const CAMPOS_PROTEGIDOS = ['arquivoCompleto', 'epubCompleto', 'livroCompleto'];

function extrairMidias(db, obj, dono, stmts) {
  const visitar = (o) => {
    if (!o || typeof o !== 'object') return;
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (typeof v === 'string' && v.length > 600 && v.startsWith('data:')) o[k] = gravarMidia(db, v, dono, stmts, CAMPOS_PROTEGIDOS.includes(k));
      else if (v && typeof v === 'object') visitar(v);
    }
  };
  visitar(obj);
}
function gravarMidia(db, dataUri, dono, stmts, protegida) {
  const m = /^data:([\w.+\/-]+)?(;[\w=-]+)*;base64,/.exec(dataUri.slice(0, 200));
  if (!m) return dataUri;
  const bin = atob(dataUri.slice(m[0].length));
  if (bin.length > MAX_MIDIA) throw new Falha('Arquivo grande demais (máximo ' + Math.round(MAX_MIDIA / 1048576) + ' MB). Para vídeos maiores, use um link do YouTube.', 413);
  const id = rand(16), partes = Math.max(1, Math.ceil(bin.length / PARTE));
  stmts.push(db.prepare('INSERT INTO midias (id, dono, mime, tamanho, partes, criado, protegida) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, dono, m[1] || 'application/octet-stream', bin.length, partes, agora(), protegida ? 1 : 0));
  for (let n = 0; n < partes; n++) {
    const pedaco = bin.slice(n * PARTE, (n + 1) * PARTE), bytes = new Uint8Array(pedaco.length);
    for (let i = 0; i < pedaco.length; i++) bytes[i] = pedaco.charCodeAt(i);
    stmts.push(db.prepare('INSERT INTO midia_partes (midia_id, n, dados) VALUES (?, ?, ?)').bind(id, n, bytes));
  }
  return '/api/midia/' + id;
}

async function limparOrfas(env, dono, obj) {
  const usados = new Set(), txt = JSON.stringify(obj);
  txt.replace(/\/api\/midia\/([a-f0-9]{16,64})/g, (_, id) => usados.add(id));
  const ids = (await env.DB.prepare('SELECT id FROM midias WHERE dono = ?').bind(dono).all()).results.map((x) => x.id).filter((id) => !usados.has(id));
  if (!ids.length) return;
  const stmts = [];
  ids.forEach((id) => { stmts.push(env.DB.prepare('DELETE FROM midia_partes WHERE midia_id = ?').bind(id)); stmts.push(env.DB.prepare('DELETE FROM midias WHERE id = ?').bind(id)); });
  await env.DB.batch(stmts);
}

async function servirMidia(env, id, req, url) {
  const m = await env.DB.prepare('SELECT mime, tamanho, protegida FROM midias WHERE id = ?').bind(id).first();
  if (!m) return new Response('Arquivo não encontrado', { status: 404 });
  // Arquivo protegido (o livro inteiro): só sai com chave de leitura válida ou com a chave do ADM.
  if (m.protegida) {
    const chave = (url && url.searchParams.get('chave')) || '';
    const ehAdm = !!(await admDaSessao(req, env));
    if (!ehAdm && !(await leituraValida(env, chave, id))) {
      return new Response('Este livro é de quem comprou. Abra pelo link que você recebeu na compra.', { status: 403 });
    }
  }
  const rs = await env.DB.prepare('SELECT dados FROM midia_partes WHERE midia_id = ? ORDER BY n').bind(id).all();
  const total = new Uint8Array(m.tamanho); let pos = 0;
  rs.results.forEach((x) => { const b = new Uint8Array(x.dados); total.set(b, pos); pos += b.length; });
  const h = { 'Content-Type': m.mime, 'Cache-Control': m.protegida ? 'private, no-store' : 'public, max-age=31536000, immutable', 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff' };
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.get('Range') || '');
  if (range) {
    let ini = range[1] === '' ? Math.max(0, total.length - parseInt(range[2], 10)) : parseInt(range[1], 10);
    let fim = range[1] !== '' && range[2] !== '' ? Math.min(parseInt(range[2], 10), total.length - 1) : total.length - 1;
    if (ini > fim || ini >= total.length) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + total.length } });
    return new Response(total.slice(ini, fim + 1), { status: 206, headers: Object.assign(h, { 'Content-Range': `bytes ${ini}-${fim}/${total.length}`, 'Content-Length': String(fim - ini + 1) }) });
  }
  return new Response(total, { headers: Object.assign(h, { 'Content-Length': String(total.length) }) });
}



// ---------------------------------------------------------------- arquivos grandes (R2)
// Audiolivros não cabem no banco: ficam no R2, e o Worker continua sendo o porteiro.
// O envio é feito direto em binário (PUT), sem base64, para aguentar centenas de MB.
const MAX_R2 = 600 * 1024 * 1024;

function exigirR2(env) {
  if (!env.R2) throw new Falha('O armazenamento de arquivos grandes (R2) ainda não está ligado neste Worker.', 503);
  return env.R2;
}

// Quem pode enviar: o Painel ADM ou o autor logado.
async function quemEnvia(req, env) {
  if (await admDaSessao(req, env)) return { id: 'admin', adm: true };
  const conta = await contaDaSessao(req, env);
  return { id: conta.id, adm: false };
}

async function novoIdDeArquivo(req, env) {
  exigirR2(env);
  const dono = await quemEnvia(req, env);
  const b = await corpo(req);
  const id = rand(16);
  const protegido = b.protegido === false ? 0 : 1;        // por padrão é protegido
  await env.DB.prepare('INSERT INTO arquivos (id, dono, nome, mime, tamanho, protegido, criado) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, dono.id, texto(b.nome, 200), texto(b.mime, 100) || 'application/octet-stream', 0, protegido, agora()).run();
  return json({ id, endereco: '/api/arquivo/' + id }, 201);
}

async function guardarArquivo(req, env, id, url) {
  const r2 = exigirR2(env);
  const dono = await quemEnvia(req, env);
  const reg = await env.DB.prepare('SELECT * FROM arquivos WHERE id = ?').bind(id).first();
  if (!reg) throw new Falha('Arquivo não encontrado. Peça um endereço novo antes de enviar.', 404);
  if (!dono.adm && reg.dono !== dono.id) throw new Falha('Este arquivo é de outra conta.', 403);
  const tam = Number(req.headers.get('Content-Length') || 0);
  if (tam > MAX_R2) throw new Falha('Arquivo grande demais (máximo ' + Math.round(MAX_R2 / 1048576) + ' MB).', 413);
  const mime = req.headers.get('Content-Type') || reg.mime || 'application/octet-stream';
  const salvo = await r2.put('arquivos/' + id, req.body, { httpMetadata: { contentType: mime } });
  await env.DB.prepare('UPDATE arquivos SET mime = ?, tamanho = ? WHERE id = ?')
    .bind(mime, (salvo && salvo.size) || tam, id).run();
  return json({ ok: true, endereco: '/api/arquivo/' + id, tamanho: (salvo && salvo.size) || tam });
}

async function apagarArquivo(req, env, id) {
  const r2 = exigirR2(env);
  const dono = await quemEnvia(req, env);
  const reg = await env.DB.prepare('SELECT * FROM arquivos WHERE id = ?').bind(id).first();
  if (!reg) return json({ ok: true });
  if (!dono.adm && reg.dono !== dono.id) throw new Falha('Este arquivo é de outra conta.', 403);
  await r2.delete('arquivos/' + id);
  await env.DB.prepare('DELETE FROM arquivos WHERE id = ?').bind(id).run();
  return json({ ok: true });
}

// Entrega o arquivo. Protegido só sai com chave de leitura; áudio precisa de Range
// para a pessoa poder arrastar a barra do tocador.
async function servirArquivo(env, id, req, url, soCabecalho) {
  const r2 = exigirR2(env);
  const reg = await env.DB.prepare('SELECT * FROM arquivos WHERE id = ?').bind(id).first();
  if (!reg) return new Response('Arquivo não encontrado', { status: 404 });
  if (reg.protegido) {
    const chave = (url && url.searchParams.get('chave')) || '';
    const ehAdm = !!(await admDaSessao(req, env));
    if (!ehAdm && !(await leituraValida(env, chave, id))) {
      return new Response('Este arquivo é de quem comprou. Abra pelo link que você recebeu na compra.', { status: 403 });
    }
  }
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.get('Range') || '');
  const h = {
    'Content-Type': reg.mime || 'application/octet-stream',
    'Cache-Control': reg.protegido ? 'private, no-store' : 'public, max-age=86400',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff'
  };
  if (soCabecalho) return new Response(null, { headers: Object.assign(h, { 'Content-Length': String(reg.tamanho || 0) }) });

  if (range && reg.tamanho) {
    const total = Number(reg.tamanho);
    let ini = range[1] === '' ? Math.max(0, total - parseInt(range[2], 10)) : parseInt(range[1], 10);
    let fim = range[1] !== '' && range[2] !== '' ? Math.min(parseInt(range[2], 10), total - 1) : total - 1;
    if (!(ini >= 0) || ini > fim || ini >= total) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + total } });
    const parte = await r2.get('arquivos/' + id, { range: { offset: ini, length: fim - ini + 1 } });
    if (!parte) return new Response('Arquivo não encontrado', { status: 404 });
    return new Response(parte.body, { status: 206, headers: Object.assign(h, {
      'Content-Range': 'bytes ' + ini + '-' + fim + '/' + total, 'Content-Length': String(fim - ini + 1) }) });
  }
  const obj = await r2.get('arquivos/' + id);
  if (!obj) return new Response('Arquivo não encontrado', { status: 404 });
  return new Response(obj.body, { headers: Object.assign(h, { 'Content-Length': String(reg.tamanho || obj.size || 0) }) });
}

// ---------------------------------------------------------------- leitura de ebooks
// Cada compra paga de um ebook gera uma "chave de leitura": um código que abre o
// livro inteiro no leitor do site, sem precisar de login.
function novoCodigoLeitura() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let t = '';
  for (let i = 0; i < 16; i++) t += ALFA_VALE[b[i] % ALFA_VALE.length];
  return t;
}

async function lerLeitura(env, codigo) {
  const row = await env.DB.prepare('SELECT dados FROM leituras WHERE codigo = ?').bind(String(codigo || '').toUpperCase()).first();
  return row ? JSON.parse(row.dados) : null;
}

async function gravarLeitura(env, l) {
  await env.DB.prepare('INSERT INTO leituras (codigo, dados, criado) VALUES (?, ?, ?) ON CONFLICT(codigo) DO UPDATE SET dados = excluded.dados')
    .bind(l.codigo, JSON.stringify(l), l.criado || agora()).run();
}

// A chave vale para um arquivo? Usada antes de entregar qualquer arquivo protegido.
async function leituraValida(env, codigo, midiaId) {
  if (!/^[A-Z0-9]{10,24}$/.test(String(codigo || '').toUpperCase())) return false;
  const l = await lerLeitura(env, codigo);
  if (!l || l.status !== 'ativa') return false;
  if (l.validade && l.validade < agora().slice(0, 10)) return false;
  return Array.isArray(l.midias) && l.midias.indexOf(midiaId) >= 0;
}

// O que a compra libera, conforme o formato escolhido: o EPUB ou as faixas do audiolivro.
function arquivosDoLivro(conta, livroId, formato) {
  const l = (conta.livros || []).find((x) => x.id === livroId);
  if (!l) return null;
  const idDe = (v) => {
    const s = typeof v === 'string' ? v : (v && (v.src || v.arquivo || v.endereco)) || '';
    const m = /\/api\/(?:midia|arquivo)\/([a-f0-9]{16,64})/.exec(s);
    return m ? m[1] : null;
  };
  if (formato === 'audio') {
    const faixas = (l.audio || []).map((f, i) => ({
      id: idDe(f), titulo: (f && f.titulo) || ('Faixa ' + (i + 1)), duracao: (f && f.duracao) || 0
    })).filter((f) => f.id);
    if (!faixas.length) return null;
    return { tipo: 'audio', ids: faixas.map((f) => f.id), faixas, titulo: l.titulo || '' };
  }
  const id = idDe(l.arquivoCompleto || l.epubCompleto || l.livroCompleto);
  if (!id) return null;
  return { tipo: 'ebook', ids: [id], titulo: l.titulo || '' };
}

// Gera as chaves dos itens digitais de um pedido pago. Devolve a lista criada.
async function criarLeiturasDoPedido(env, p) {
  const feitas = [];
  const itens = (p.itens || []).filter((i) => i && i.autorId && i.livroId && i.tipo !== 'vale');
  for (const i of itens) {
    const formato = i.formatoEscolhido || i.formato || 'ebook';
    if (formato === 'fisico') continue;                      // livro em papel não tem chave
    const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(i.autorId).first();
    if (!row) continue;
    const arq = arquivosDoLivro(JSON.parse(row.dados), i.livroId, formato);
    if (!arq) continue;                                      // sem arquivo: nada a liberar
    if ((p.leituras || []).some((x) => x.livroId === i.livroId && x.formato === formato)) continue;
    const l = {
      codigo: novoCodigoLeitura(), status: 'ativa', criado: agora(),
      pedidoId: p.id, livroId: i.livroId, autorId: i.autorId, formato: arq.tipo,
      titulo: arq.titulo || i.titulo || '', autor: i.autor || '',
      midias: arq.ids, faixas: arq.faixas || null, validade: '',
      nome: (p.cliente && p.cliente.nome) || '', email: (p.cliente && p.cliente.email) || ''
    };
    await gravarLeitura(env, l);
    if (l.email) await env.DB.prepare('INSERT OR IGNORE INTO leitor_chaves (email, codigo, criado) VALUES (?, ?, ?)').bind(String(l.email).trim().toLowerCase(), l.codigo, agora()).run();
    feitas.push({ codigo: l.codigo, livroId: l.livroId, titulo: l.titulo, formato: l.formato });
  }
  return feitas;
}

// O leitor pergunta o que uma chave abre.
async function abrirLeitura(env, codigo) {
  const l = await lerLeitura(env, codigo);
  if (!l) throw new Falha('Chave de leitura não encontrada. Confira o link que você recebeu.', 404);
  if (l.status !== 'ativa') throw new Falha('Esta chave de leitura foi cancelada.', 403);
  if (l.validade && l.validade < agora().slice(0, 10)) throw new Falha('Esta chave de leitura venceu.', 403);
  if (l.formato === 'audio') {
    const faixas = (l.faixas || l.midias.map((id, i) => ({ id, titulo: 'Faixa ' + (i + 1) })))
      .map((f, i) => ({ titulo: f.titulo || ('Faixa ' + (i + 1)), duracao: f.duracao || 0,
        arquivo: '/api/arquivo/' + (f.id || l.midias[i]) + '?chave=' + l.codigo }));
    return json({ ok: true, formato: 'audio', titulo: l.titulo, autor: l.autor, livroId: l.livroId, faixas });
  }
  return json({ ok: true, formato: 'ebook', titulo: l.titulo, autor: l.autor, livroId: l.livroId,
    arquivo: '/api/midia/' + l.midias[0] + '?chave=' + l.codigo });
}

// Baixa o livro comprado. Vale a mesma chave de leitura do pedido; chave cancelada ou vencida não baixa nada.
async function baixarLivro(env, codigo, req, url) {
  const aviso = (titulo, corpoHtml, status) => new Response('<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>' + escHtml(titulo) + '</title></head><body style="font-family:Arial,sans-serif;max-width:560px;margin:40px auto;padding:0 18px;color:#0b1f3a"><h2>' + escHtml(titulo) + '</h2>' + corpoHtml + '<p><a href="/livros.html?meus=1">Ir para Meus livros</a></p></body></html>',
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' } });
  const l = await lerLeitura(env, codigo);
  if (!l || !(l.midias || []).length || !(await leituraValida(env, codigo, l.midias[0]))) return aviso('Este link não está ativo', '<p>Confira o link que você recebeu na compra ou fale com contato@solucoesomega.com.br.</p>', 404);
  const audio = l.formato === 'audio', f = url.searchParams.get('f'), n = audio ? parseInt(f, 10) : 0, faixas = l.faixas || l.midias.map((id, i) => ({ id, titulo: 'Faixa ' + (i + 1) }));
  // Audiolivro tem várias faixas: sem o número, mostra a lista para baixar uma a uma.
  if (audio && !faixas[n]) return aviso(l.titulo || 'Seu audiolivro', '<p>Toque em cada faixa para baixar:</p><ol>' + faixas.map((x, i) => '<li style="margin:10px 0"><a href="/api/baixar/' + codigo + '?f=' + i + '">' + escHtml(x.titulo) + '</a></li>').join('') + '</ol>', 200);
  const id = audio ? faixas[n].id || l.midias[n] : l.midias[0], comChave = new URL(url); comChave.searchParams.set('chave', codigo);
  const naMidia = await env.DB.prepare('SELECT 1 FROM midias WHERE id = ?').bind(id).first();
  const r = naMidia ? await servirMidia(env, id, req, comChave) : await servirArquivo(env, id, req, comChave);
  if (!r.ok) return r.status === 416 ? r : aviso('Não foi possível baixar agora', '<p>O arquivo do livro não foi encontrado. Fale com contato@solucoesomega.com.br.</p>', r.status);
  const mime = String(r.headers.get('Content-Type') || '').split(';')[0], ext = { 'application/epub+zip': 'epub', 'application/pdf': 'pdf', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/wav': 'wav', 'audio/ogg': 'ogg' }[mime] || (audio ? 'mp3' : 'epub');
  const nome = ((l.titulo || 'livro') + (audio ? ' - ' + String(n + 1).padStart(2, '0') + ' ' + faixas[n].titulo : '')).replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'livro';
  const h = new Headers(r.headers), simples = nome.normalize('NFD').replace(/[^\x20-\x7e]/g, '');
  h.set('Content-Disposition', 'attachment; filename="' + (simples.trim() || 'livro') + '.' + ext + '"; filename*=UTF-8\'\'' + encodeURIComponent(nome + '.' + ext).replace(/['()]/g, (c) => '%' + c.charCodeAt(0).toString(16)));
  return new Response(r.body, { status: r.status, headers: h });
}
// ADM: libera o que faltar (arquivo enviado depois da venda) e manda de novo o e-mail com os links.
async function reenviarEbooks(env, id) {
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(), p = row && JSON.parse(row.dados); if (!p) throw new Falha('Pedido não encontrado.', 404);
  if (!['pago', 'enviado', 'entregue'].includes(p.status)) throw new Falha('O e-book só é enviado depois do pagamento.', 409);
  const novas = await criarLeiturasDoPedido(env, p), todas = (p.leituras || []).concat(novas);
  if (!todas.length) throw new Falha('Este livro ainda não tem o arquivo digital. O autor precisa enviar o EPUB em Meus Livros; depois, clique aqui de novo.', 409);
  const foi = await emailLivrosLiberados(env, p, todas);
  const q = await mudarPedido(env, id, (x) => { x.leituras = (x.leituras || []).concat(novas); if (foi) x.emailEnviado = agora(); });
  if (!foi) throw new Falha('O livro está liberado, mas o e-mail não saiu. Copie o link e envie ao leitor.', 502);
  return q || p;
}

// ---------------------------------------------------------------- senhas
async function hashNovo(senha) {
  const salt = rand(16), it = 100000;
  return 'pbkdf2$' + it + '$' + salt + '$' + await pbkdf2(String(senha), salt, it);
}
async function conferirSenha(env, row, senha) {
  if (!row || !row.pwd) return false;
  const p = row.pwd.split('$');
  if (p[0] === 'pbkdf2') return igual(await pbkdf2(senha, p[2], +p[1]), p[3]);
  if (p[0] === 'legado' && igual(hashLegado(senha), p.slice(1).join('$'))) {
    // Conta importada do modo navegador: troca pelo formato seguro no primeiro login
    await env.DB.prepare('UPDATE contas SET pwd = ? WHERE id = ?').bind(await hashNovo(senha), row.id).run();
    return true;
  }
  return false;
}
async function pbkdf2(senha, saltHex, it) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(senha), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: hexBytes(saltHex), iterations: it }, key, 256);
  return hex(bits);
}
// Mesmo cálculo do site antigo (só para aceitar senhas de contas importadas)
function hashLegado(s) {
  let h = 0; s = String(s || '');
  for (let i = 0; i < s.length; i++) { h = ((h << 5) - h) + s.charCodeAt(i); h |= 0; }
  return 'h' + Math.abs(h).toString(36) + '_' + s.length;
}

// ---------------------------------------------------------------- utilidades
async function limitar(env, chave, max, janela, msg, soContar) {
  const now = Date.now(), row = await env.DB.prepare('SELECT n, ate FROM tentativas WHERE chave = ?').bind(chave).first();
  if (row && row.ate > now && row.n >= max) throw new Falha(msg, 429);
  if (!row || row.ate <= now) await env.DB.prepare('INSERT INTO tentativas (chave, n, ate) VALUES (?, 1, ?) ON CONFLICT(chave) DO UPDATE SET n = 1, ate = excluded.ate').bind(chave, now + janela * 1000).run();
  else await env.DB.prepare('UPDATE tentativas SET n = n + 1 WHERE chave = ?').bind(chave).run();
}
// Só consulta o limite (não conta). Conta-se depois, quando o e-mail é de fato enviado.
async function verLimite(env, chave, max, msg) {
  const row = await env.DB.prepare('SELECT n, ate FROM tentativas WHERE chave = ?').bind(chave).first();
  if (row && row.ate > Date.now() && row.n >= max) throw new Falha(msg, 429);
}
async function corpo(req) {
  const len = +(req.headers.get('Content-Length') || 0);
  if (len > MAX_BODY) throw new Falha('Envio grande demais. Reduza os arquivos ou use links do YouTube.', 413);
  const t = await req.text();
  if (t.length > MAX_BODY) throw new Falha('Envio grande demais.', 413);
  try { return JSON.parse(t || '{}'); } catch (e) { throw new Falha('Dados inválidos.'); }
}
function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {}) });
}
function bearer(req) { const a = req.headers.get('Authorization') || ''; return a.startsWith('Bearer ') ? a.slice(7).trim() : ''; }
function ip(req) { return req.headers.get('CF-Connecting-IP') || 'local'; }
function agora() { return new Date().toISOString(); }
function texto(v, n) { return String(v == null ? '' : v).slice(0, n); }
function norm(t) { return String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim(); }
function rand(n) { const b = new Uint8Array(n); crypto.getRandomValues(b); return hex(b); }
function hex(buf) { return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join(''); }
function hexBytes(h) { const b = new Uint8Array(h.length / 2); for (let i = 0; i < b.length; i++) b[i] = parseInt(h.substr(i * 2, 2), 16); return b; }
async function sha(t) { return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))); }
function igual(a, b) {
  a = String(a); b = String(b); let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}


// ---------------------------------------------------------------- Correios (CWS)
// Documentação: https://www.correios.com.br/atendimento/developers — Token, Preço, Prazo, CEP e Rastro.
// A senha da API fica só no Worker (segredo); o site nunca vê a senha nem o token.
let correiosToken = null;   // { token, expira } guardado na memória do Worker
function correiosLigado(env) { return !!(env.CORREIOS_USUARIO && env.CORREIOS_SENHA_API && env.CORREIOS_CARTAO && env.CORREIOS_CEP_ORIGEM); }
function correiosBase(env) { return /^hom/i.test(String(env.CORREIOS_AMBIENTE || '')) ? 'https://apihom.correios.com.br' : 'https://api.correios.com.br'; }
function soNum(v) { return String(v == null ? '' : v).replace(/\D/g, ''); }
function correiosServicos(env) {
  const txt = String(env.CORREIOS_SERVICOS || '03220:SEDEX,03298:PAC');
  return txt.split(',').map((x) => { const [c, n] = x.split(':'); return { codigo: soNum(c).padStart(5, '0'), nome: (n || '').trim() || soNum(c) }; }).filter((x) => x.codigo.length === 5).slice(0, 6);
}
async function correiosAuth(env, forcar) {
  if (!correiosLigado(env)) throw new Falha('Correios ainda não configurado no Worker.', 503);
  if (!forcar && correiosToken && correiosToken.expira - Date.now() > 5 * 60 * 1000) return correiosToken.token;
  const corpoReq = { numero: soNum(env.CORREIOS_CARTAO) };
  if (env.CORREIOS_CONTRATO) corpoReq.contrato = soNum(env.CORREIOS_CONTRATO);
  if (env.CORREIOS_DR) corpoReq.dr = Number(env.CORREIOS_DR);
  const res = await fetch(correiosBase(env) + '/token/v1/autentica/cartaopostagem', {
    method: 'POST',
    headers: { 'Authorization': 'Basic ' + btoa(String(env.CORREIOS_USUARIO).trim() + ':' + String(env.CORREIOS_SENHA_API).trim()), 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify(corpoReq)
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.token) {
    correiosToken = null;
    throw new Falha('Os Correios recusaram o acesso (' + res.status + '): ' + correiosMsg(d, 'confira usuário, senha da API e cartão de postagem.'), 502);
  }
  const exp = Date.parse(d.expiraEm || '') || (Date.now() + 60 * 60 * 1000);
  const cartao = d.cartaoPostagem || {};
  correiosToken = { token: d.token, expira: exp, contrato: cartao.contrato || '', dr: cartao.dr || '' };
  return d.token;
}
function correiosMsg(d, padrao) {
  if (!d) return padrao;
  if (Array.isArray(d.msgs) && d.msgs.length) return d.msgs.join(' ');
  return d.msg || d.mensagem || d.message || d.txErro || padrao;
}
async function correiosGet(env, caminho) {
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const token = await correiosAuth(env, tentativa > 0);
    const res = await fetch(correiosBase(env) + caminho, { headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' } });
    if (res.status === 401 && tentativa === 0) continue;   // token vencido: pede outro e tenta de novo
    const d = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, d };
  }
}
function correiosMedidas(env, qtd) {
  const peso = Math.max(50, Number(env.CORREIOS_PESO_LIVRO) || 400);
  const m = String(env.CORREIOS_MEDIDAS || '23x16x3').split(/x/i).map(Number);
  const c = m[0] || 23, l = m[1] || 16, a = m[2] || 3;
  // Livros empilhados: soma peso e altura; os Correios pedem no mínimo 16x11x2 cm.
  return { peso: Math.round(peso * qtd), comprimento: Math.max(16, Math.ceil(c)), largura: Math.max(11, Math.ceil(l)), altura: Math.min(100, Math.max(2, Math.ceil(a * qtd))) };
}
function reais(v) { const n = parseFloat(String(v == null ? '' : v).replace(/\./g, '').replace(',', '.')); return isFinite(n) ? Math.round(n * 100) / 100 : null; }
function nPos(v) { const n = parseFloat(String(v == null ? '' : v).replace(',', '.')); return isFinite(n) && n > 0 ? n : 0; }
// Monta os pacotes do pedido: um por CEP de origem. Para cada livro físico usa, nesta ordem,
// os dados do livro (Painel ADM), os "Dados de entrega" do autor e os padrões do Worker.
async function correiosPacotes(env, itens, qtdAvulsa) {
  const padraoPeso = Math.max(50, Number(env.CORREIOS_PESO_LIVRO) || 400);
  const pm = String(env.CORREIOS_MEDIDAS || '23x16x3').split(/x/i).map(Number);
  const padrao = { c: pm[0] || 23, l: pm[1] || 16, a: pm[2] || 3 };
  const origemPadrao = soNum(env.CORREIOS_CEP_ORIGEM), centro = env.DB ? await centroEnvio(env) : null;
  const fis = (Array.isArray(itens) ? itens : []).filter((i) => i && i.tipo !== 'vale' && i.formato !== 'ebook' && i.formato !== 'audio').slice(0, 50);
  if (!fis.length) fis.push({ qty: Math.min(50, Math.max(1, parseInt(qtdAvulsa, 10) || 1)) });
  const contas = {}, grupos = {};
  for (const i of fis) {
    const qtd = Math.max(1, Math.min(999, parseInt(i.qty, 10) || 1));
    let l = null, ent = {};
    if (i.autorId && i.livroId && env.DB) {
      if (!(i.autorId in contas)) { const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(String(i.autorId)).first(); contas[i.autorId] = row ? JSON.parse(row.dados) : null; }
      const u = contas[i.autorId];
      if (u) { ent = u.entrega || {}; l = (u.livros || []).find((x) => x.id === i.livroId) || null; }
    }
    l = l || {};
    const peso = nPos(l.peso) || nPos(ent.peso) || padraoPeso;
    const c = nPos(l.altura) || nPos(ent.comp) || padrao.c;
    const lg = nPos(l.largura) || nPos(ent.larg) || padrao.l;
    const a = nPos(l.espessura) || nPos(ent.alt) || padrao.a;
    let origem = soNum(l.cepOrigem); if (origem.length !== 8) origem = soNum(ent.cep); if (origem.length !== 8) origem = origemPadrao;
    if (noCentro(centro, i.livroId)) origem = centro.cep;
    const g = grupos[origem] = grupos[origem] || { origem, peso: 0, comprimento: 0, largura: 0, altura: 0, livros: 0 };
    g.peso += peso * qtd; g.livros += qtd;
    // Livros deitados um sobre o outro: maior comprimento, maior largura e soma das espessuras.
    const lados = [c, lg].sort((x, y) => y - x);
    g.comprimento = Math.max(g.comprimento, lados[0]); g.largura = Math.max(g.largura, lados[1]); g.altura += a * qtd;
  }
  return Object.values(grupos).map((g) => ({
    origem: g.origem, livros: g.livros,
    peso: Math.max(50, Math.round(g.peso)),
    comprimento: Math.min(100, Math.max(16, Math.ceil(g.comprimento))),
    largura: Math.min(100, Math.max(11, Math.ceil(g.largura))),
    altura: Math.min(100, Math.max(2, Math.ceil(g.altura)))
  }));
}
async function correiosCotarPacote(env, s, pac, cep, extra) {
  const qs = '?cepOrigem=' + pac.origem + '&cepDestino=' + cep + '&psObjeto=' + pac.peso + '&tpObjeto=2&comprimento=' + pac.comprimento + '&largura=' + pac.largura + '&altura=' + pac.altura + extra;
  const [pr, pz] = await Promise.all([
    correiosGet(env, '/preco/v1/nacional/' + s.codigo + qs),
    correiosGet(env, '/prazo/v1/nacional/' + s.codigo + '?cepOrigem=' + pac.origem + '&cepDestino=' + cep)
  ]);
  const valor = pr.ok && pr.d ? reais(pr.d.pcFinal != null ? pr.d.pcFinal : pr.d.pcBase) : null;
  if (valor == null) return { ok: false, erro: correiosMsg(pr.d, 'Serviço indisponível para este CEP.') };
  const prazo = pz.ok && pz.d && pz.d.prazoEntrega != null ? Number(pz.d.prazoEntrega) : null;
  return { ok: true, valor, prazo, dataMaxima: pz.ok && pz.d ? pz.d.dataMaxima || null : null };
}
function pacoteAvulso(a) {
  const peso = nPos(a.peso), comp = nPos(a.comp), larg = nPos(a.larg), alt = nPos(a.alt);
  if (soNum(a.cep).length !== 8) throw new Falha('Informe o CEP de onde você envia (8 números).');
  if (!peso || !comp || !larg || !alt) throw new Falha('Informe peso, comprimento, largura e altura.');
  const lados = [comp, larg].sort((x, y) => y - x);
  return { origem: soNum(a.cep), livros: 1, peso: Math.max(50, Math.round(peso)), comprimento: Math.min(100, Math.max(16, Math.ceil(lados[0]))), largura: Math.min(100, Math.max(11, Math.ceil(lados[1]))), altura: Math.min(100, Math.max(2, Math.ceil(alt))) };
}
async function cotarCorreios(env, cep, pacotes) {
  // Os Correios só aceitam o contrato junto com a DR (regional). Sem CORREIOS_DR, usa a que vier no token; sem nenhuma, não manda o contrato.
  await correiosAuth(env);
  const contrato = soNum(env.CORREIOS_CONTRATO || (correiosToken && correiosToken.contrato)), dr = soNum(env.CORREIOS_DR || (correiosToken && correiosToken.dr));
  const extra = contrato && dr ? '&nuContrato=' + contrato + '&nuDR=' + dr : '';
  return Promise.all(correiosServicos(env).map(async (s) => {
    try {
      const partes = await Promise.all(pacotes.map((pac) => correiosCotarPacote(env, s, pac, cep, extra)));
      const ruim = partes.find((x) => !x.ok);
      if (ruim) return { codigo: s.codigo, nome: s.nome, ok: false, erro: ruim.erro };
      const valor = Math.round(partes.reduce((a, x) => a + x.valor, 0) * 100) / 100;
      const prazos = partes.map((x) => x.prazo).filter((x) => x != null);
      return { codigo: s.codigo, nome: s.nome, ok: true, valor, prazo: prazos.length ? Math.max.apply(null, prazos) : null, dataMaxima: partes.length === 1 ? partes[0].dataMaxima : null, pacotes: pacotes.length };
    } catch (e) {
      if (e instanceof Falha && e.status === 502) throw e;
      return { codigo: s.codigo, nome: s.nome, ok: false, erro: 'Não foi possível consultar agora.' };
    }
  }));
}
async function correiosFrete(req, env) {
  if (!correiosLigado(env)) return json({ ok: false, ligado: false, opcoes: [] });
  const b = await corpo(req);
  const cep = soNum(b.cep);
  if (cep.length !== 8) throw new Falha('CEP com 8 números.');
  // "avulso": teste de frete da aba Entregas do painel do autor (CEP e medidas da tela, mesmo sem salvar).
  // É só simulação: as compras sempre mandam "itens" e usam os dados salvos.
  const pacotes = b.avulso ? [pacoteAvulso(b.avulso)] : await correiosPacotes(env, b.itens, b.quantidade);
  if (pacotes.some((x) => x.origem.length !== 8)) return json({ ok: false, ligado: true, cep, opcoes: [], erro: 'CEP de origem não configurado.' });
  if (pacotes.some((x) => x.peso > 30000)) return json({ ok: false, ligado: true, cep, opcoes: [], erro: 'O pedido passa de 30 kg por pacote. Divida em dois pedidos.' });
  const opcoes = await cotarCorreios(env, cep, pacotes);
  return json({ ok: true, ligado: true, cep, opcoes, pacotes: pacotes.map((x) => ({ origem: x.origem, livros: x.livros, peso: x.peso, medidas: x.comprimento + 'x' + x.largura + 'x' + x.altura })) });
}
async function correiosCep(env, cep) {
  if (!correiosLigado(env)) return { ok: false, ligado: false };
  const r = await correiosGet(env, '/cep/v2/enderecos/' + cep);
  if (!r.ok || !r.d) return { ok: false, ligado: true, erro: correiosMsg(r.d, 'CEP não encontrado.') };
  const d = r.d;
  return { ok: true, ligado: true, endereco: { cep, uf: d.uf || '', cidade: d.localidade || d.cidade || '', bairro: d.bairro || '', rua: d.logradouro || '' } };
}
async function correiosRastro(env, codigo) {
  if (!correiosLigado(env)) return { ok: false, ligado: false };
  const r = await correiosGet(env, '/srorastro/v1/objetos/' + codigo + '?resultado=T');
  const obj = r.ok && r.d && Array.isArray(r.d.objetos) ? r.d.objetos[0] : null;
  if (!obj || obj.mensagem && !obj.eventos) return { ok: false, ligado: true, erro: (obj && obj.mensagem) || correiosMsg(r.d, 'Objeto não encontrado.') };
  const eventos = (obj.eventos || []).map((e) => ({
    data: e.dtHrCriado || '', descricao: e.descricao || '', detalhe: e.detalhe || '', codigo: e.codigo || '', tipo: e.tipo || '',
    local: e.unidade && e.unidade.endereco ? [e.unidade.endereco.cidade, e.unidade.endereco.uf].filter(Boolean).join('/') : (e.unidade && e.unidade.nome) || ''
  }));
  return { ok: true, ligado: true, codigo, servico: obj.tipoPostal && obj.tipoPostal.descricao || '', eventos };
}
async function correiosTeste(env) {
  const faltando = ['CORREIOS_USUARIO', 'CORREIOS_SENHA_API', 'CORREIOS_CARTAO', 'CORREIOS_CEP_ORIGEM'].filter((k) => !env[k]);
  if (faltando.length) return json({ ok: false, faltando, ambiente: correiosBase(env) });
  try {
    await correiosAuth(env, true);
    return json({ ok: true, ambiente: correiosBase(env), expira: new Date(correiosToken.expira).toISOString(), servicos: correiosServicos(env) });
  } catch (e) { return json({ ok: false, erro: e.message, ambiente: correiosBase(env) }); }
}


// ---------------------------------------------------------------- formas de entrega (loja > autor > livro)
// Cada livro usa a forma de entrega escolhida nele; se não houver, a do autor; se não houver, a da loja.
// Formas: Correios, Melhor Envio, taxa fixa (valor por Brasil, estado ou cidade), frete grátis
// (Brasil, estados ou cidades) e retirada no local. O destino é sempre reconhecido pelo CEP, no servidor.
const UFS = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ');
const FAIXAS_CEP = [[1000, 19999, 'SP'], [20000, 28999, 'RJ'], [29000, 29999, 'ES'], [30000, 39999, 'MG'], [40000, 48999, 'BA'], [49000, 49999, 'SE'], [50000, 56999, 'PE'], [57000, 57999, 'AL'], [58000, 58999, 'PB'], [59000, 59999, 'RN'], [60000, 63999, 'CE'], [64000, 64999, 'PI'], [65000, 65999, 'MA'], [66000, 68899, 'PA'], [68900, 68999, 'AP'], [69000, 69299, 'AM'], [69300, 69399, 'RR'], [69400, 69899, 'AM'], [69900, 69999, 'AC'], [70000, 72799, 'DF'], [72800, 72999, 'GO'], [73000, 73699, 'DF'], [73700, 76799, 'GO'], [76800, 76999, 'RO'], [77000, 77999, 'TO'], [78000, 78899, 'MT'], [78900, 78999, 'RO'], [79000, 79999, 'MS'], [80000, 87999, 'PR'], [88000, 89999, 'SC'], [90000, 99999, 'RS']];
function ufDoCep(cep) { const n = parseInt(String(cep).slice(0, 5), 10), f = FAIXAS_CEP.find((x) => n >= x[0] && n <= x[1]); return f ? f[2] : ''; }
function ehFisico(i) { return !!i && i.tipo !== 'vale' && i.formato !== 'ebook' && i.formato !== 'audio'; }

// Limpa a configuração (ela pode vir da tela do autor) e garante os limites.
function normFrete(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const f = x.fixo || {}, g = x.gratis || {}, r = x.retirada || {};
  const regiao = (q) => { const uf = UFS.includes(String(q && q.uf || '').toUpperCase()) ? String(q.uf).toUpperCase() : ''; return { uf, cidade: uf ? texto(q.cidade, 80).trim() : '' }; };
  const lista = (l) => (Array.isArray(l) ? l : []).filter((q) => q && typeof q === 'object').slice(0, 200);
  const cfg = {
    correios: !!x.correios, melhorenvio: !!x.melhorenvio,
    fixo: { on: !!f.on, prazo: texto(f.prazo, 60).trim(), regras: lista(f.regras).map((q) => Object.assign(regiao(q), { valor: Math.min(1000, centavos(nPos(q.valor))) })).filter((q) => q.valor > 0) },
    gratis: { on: !!g.on, min: Math.min(100000, centavos(nPos(g.min))), regras: lista(g.regras).map(regiao).filter((q) => q.uf) },
    retirada: { on: !!r.on, local: texto(r.local, 200).trim() }
  };
  if (!cfg.fixo.regras.length) cfg.fixo.on = false;
  return cfg;
}
function temForma(c) { return !!c && (c.correios || c.melhorenvio || c.fixo.on || c.gratis.on || c.retirada.on); }
async function freteDaLoja(env) {
  const row = await env.DB.prepare("SELECT dados FROM config WHERE chave = 'frete'").first();
  if (row) { try { const c = normFrete(JSON.parse(row.dados)); if (c) return c; } catch (e) {} }
  // Antes desta versão as opções ficavam na lista "ocultos": continuam valendo até o ADM salvar a tela nova.
  const l = await ocultos(env), g = cfgDe(l, 'gratis'), f = cfgDe(l, 'fixo'), r = cfgDe(l, 'retirada');
  return normFrete({ correios: cfgDe(l, 'correios') !== '0', melhorenvio: false, fixo: { on: f !== null, regras: [{ uf: '', valor: f }] }, gratis: { on: g !== null, min: g, regras: [] }, retirada: { on: r !== null, local: r || '' } });
}
async function salvarFreteLoja(req, env) {
  const cfg = normFrete((await corpo(req)).dados);
  if (!temForma(cfg)) throw new Falha('Escolha pelo menos uma forma de entrega.');
  await gravarConfigObj(env, 'frete', cfg);
  return json({ dados: cfg });
}
async function gravarConfigObj(env, chave, d) {
  await env.DB.prepare('INSERT INTO config (chave, dados, atualizado) VALUES (?, ?, ?) ON CONFLICT(chave) DO UPDATE SET dados = excluded.dados, atualizado = excluded.atualizado').bind(chave, JSON.stringify(d), agora()).run();
}
// A regra mais específica vence: cidade, depois estado, depois Brasil.
function regraDaRegiao(regras, d) {
  return regras.find((q) => q.uf && q.cidade && q.uf === d.uf && d.cidade && norm(q.cidade) === norm(d.cidade)) ||
    regras.find((q) => q.uf && !q.cidade && q.uf === d.uf) || regras.find((q) => !q.uf) || null;
}
// Junta os livros que têm a mesma forma de entrega: cada grupo tem o seu frete.
async function gruposFrete(env, itens) {
  const loja = await freteDaLoja(env), cd = await centroEnvio(env), contas = {}, grupos = {};
  for (const i of itens.filter(ehFisico).slice(0, 50)) {
    if (i.autorId && !(i.autorId in contas)) { const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(String(i.autorId)).first(); contas[i.autorId] = row ? JSON.parse(row.dados) : null; }
    const u = contas[i.autorId] || {}, l = (u.livros || []).find((x) => x.id === i.livroId) || {};
    const doLivro = normFrete(l.frete), doAutor = normFrete(u.entrega && u.entrega.frete);
    const nivel = temForma(doLivro) ? 'livro' : temForma(doAutor) ? 'autor' : 'loja';
    const cfg = nivel === 'livro' ? doLivro : nivel === 'autor' ? doAutor : loja;
    // Livro que sai do centro de distribuição não divide pacote com livro que sai do autor.
    const centro = noCentro(cd, i.livroId), k = (nivel === 'loja' ? 'loja' : 'g' + (await sha(i.autorId + '|' + JSON.stringify(cfg))).slice(0, 14)) + (centro ? 'cd' : '');
    const g = grupos[k] = grupos[k] || { k, nivel, cfg, centro, itens: [], fisico: 0, porAutor: {} };
    const qtd = Math.max(1, Math.min(999, parseInt(i.qty, 10) || 1));
    const pr = l.formatos && l.formatos.fisico && Number(l.formatos.fisico.preco) > 0 ? Number(l.formatos.fisico.preco) : Number(l.preco != null ? l.preco : i.preco) || 0;
    g.fisico = centavos(g.fisico + pr * qtd);
    const a = g.porAutor[i.autorId || ''] = g.porAutor[i.autorId || ''] || { nome: u.nome || texto(i.autor, 120), valor: 0, livros: [], titulos: [] };
    a.valor = centavos(a.valor + pr * qtd); a.livros.push(i.livroId || ''); a.titulos.push(texto(l.titulo || i.titulo, 120));
    g.itens.push({ autorId: i.autorId, livroId: i.livroId, qty: qtd, formato: 'fisico' });
  }
  return Object.values(grupos);
}
const cepCache = new Map();
async function enderecoDoCep(env, cep) {
  if (cepCache.has(cep)) return cepCache.get(cep);
  let r = null;
  if (correiosLigado(env)) { try { const c = await correiosCep(env, cep); if (c.ok && c.endereco.cidade) r = c.endereco; } catch (e) {} }
  if (!r) {   // Sem os Correios: consulta pública do ViaCEP (só o número do CEP é enviado).
    try {
      const v = await (await fetch('https://viacep.com.br/ws/' + cep + '/json/', { signal: AbortSignal.timeout(4000) })).json();
      if (v && !v.erro && v.localidade) r = { cep, uf: v.uf || '', cidade: v.localidade, bairro: v.bairro || '', rua: v.logradouro || '' };
    } catch (e) {}
  }
  if (r) { if (cepCache.size > 500) cepCache.clear(); cepCache.set(cep, r); }
  return r;
}
async function destinoDoCep(env, cep, grupos) {
  const d = { cep, uf: ufDoCep(cep), cidade: '' };
  // A cidade só é consultada quando alguma regra depende dela.
  if (grupos.some((g) => (g.cfg.fixo.on && g.cfg.fixo.regras.some((q) => q.cidade)) || (g.cfg.gratis.on && g.cfg.gratis.regras.some((q) => q.cidade)))) {
    const e = await enderecoDoCep(env, cep);
    if (e) { d.cidade = e.cidade; if (UFS.includes(e.uf)) d.uf = e.uf; } else d.semCidade = true;
  }
  return d;
}
async function cotarMelhorEnvio(env, cep, pacotes) {
  const lista = await Promise.all(pacotes.map(async (pac) => {
    const res = await fetch(meBase(env) + '/api/v2/me/shipment/calculate', {
      method: 'POST', signal: AbortSignal.timeout(12000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.MELHOR_ENVIO_TOKEN, 'User-Agent': 'Solucoes Omega Livros (' + (env.EMAIL_REMETENTE || 'contato') + ')' },
      body: JSON.stringify({ from: { postal_code: pac.origem }, to: { postal_code: cep }, volumes: [{ width: pac.largura, height: pac.altura, length: pac.comprimento, weight: pac.peso / 1000, insurance: 0 }], options: { receipt: false, own_hand: false } })
    });
    const d = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(d)) throw new Error('Melhor Envio ' + res.status + (d && d.message ? ': ' + d.message : ''));
    return d.filter((x) => x && !x.error && nPos(x.custom_price || x.price));
  }));
  // Mais de um pacote: só serve o serviço que atende todos.
  return (lista[0] || []).filter((s) => lista.every((l) => l.some((x) => x.id === s.id))).map((s) => {
    const partes = lista.map((l) => l.find((x) => x.id === s.id));
    const prazos = partes.map((x) => Number(x.custom_delivery_time || x.delivery_time) || 0);
    return { codigo: String(s.id), nome: texto(((s.company && s.company.name) || '') + ' ' + (s.name || ''), 60).trim(), valor: centavos(partes.reduce((a, x) => a + nPos(x.custom_price || x.price), 0)), prazo: Math.max(...prazos) || null };
  }).sort((a, b) => a.valor - b.valor).slice(0, 8);
}
// Opções de um grupo para um destino. "so" limita às consultas necessárias (na hora de gravar o pedido).
async function opcoesDoGrupo(env, g, d, so) {
  const c = g.cfg, ops = [], avisos = []; let faltaCep = false;
  const quer = (m) => !so || so === m;
  if (c.gratis.on && quer('gratis')) {
    const base = { k: 'gratis', modo: 'gratis', nome: 'Frete grátis', valor: 0 };
    if (c.gratis.regras.length && !d) faltaCep = true;
    else if (!c.gratis.regras.length || regraDaRegiao(c.gratis.regras, d)) {
      if (g.fisico >= c.gratis.min) ops.push(Object.assign(base, { ok: true, desc: c.gratis.min ? 'Compras a partir de R$ ' + c.gratis.min.toFixed(2).replace('.', ',') : 'Sem custo de envio' }));
      else ops.push(Object.assign(base, { ok: false, desc: 'A partir de R$ ' + c.gratis.min.toFixed(2).replace('.', ',') + ' (faltam R$ ' + (c.gratis.min - g.fisico).toFixed(2).replace('.', ',') + ')' }));
    }
  }
  if (c.fixo.on && quer('fixo')) {
    if (!d && c.fixo.regras.some((q) => q.uf)) faltaCep = true;
    else { const q = regraDaRegiao(c.fixo.regras, d || {}); if (q) ops.push({ k: 'fixo', modo: 'fixo', nome: 'Entrega com taxa fixa', valor: q.valor, ok: true, prazoTexto: c.fixo.prazo, desc: (c.fixo.prazo ? 'Prazo: ' + c.fixo.prazo + '. ' : '') + 'Enviado com código de rastreio', regiao: q.cidade ? q.cidade + '/' + q.uf : q.uf || 'Brasil' }); }
  }
  if (c.retirada.on && quer('retirada')) ops.push({ k: 'retirada', modo: 'retirada', nome: 'Retirar no local', valor: 0, ok: true, desc: c.retirada.local || 'Sem custo', local: c.retirada.local });
  const usaCor = c.correios && correiosLigado(env) && quer('correios'), usaMe = c.melhorenvio && env.MELHOR_ENVIO_TOKEN && quer('melhorenvio');
  if ((usaCor || usaMe) && !d) faltaCep = true;
  else if (usaCor || usaMe) {
    const pacotes = await correiosPacotes(env, g.itens);
    const problema = pacotes.some((x) => x.origem.length !== 8) ? 'CEP de origem não configurado.' : pacotes.some((x) => x.peso > 30000) ? 'O pedido passa de 30 kg por pacote. Divida em dois pedidos.' : '';
    if (problema) avisos.push(problema);
    else await Promise.all([
      usaCor && cotarCorreios(env, d.cep, pacotes).then((l) => {
        l.filter((x) => x.ok).forEach((x) => ops.push({ k: 'correios-' + x.codigo, modo: 'correios', codigo: x.codigo, nome: 'Correios ' + x.nome, valor: x.valor, prazo: x.prazo, ok: true, desc: x.prazo ? 'Até ' + x.prazo + (x.prazo === 1 ? ' dia útil' : ' dias úteis') + ' após a postagem' : 'Prazo informado na postagem' }));
        if (!l.some((x) => x.ok)) avisos.push('Os Correios não calcularam este CEP' + (l[0] && l[0].erro ? ': ' + l[0].erro : '.'));
      }).catch(() => avisos.push('Não foi possível consultar os Correios agora.')),
      usaMe && cotarMelhorEnvio(env, d.cep, pacotes).then((l) => {
        l.forEach((x) => ops.push({ k: 'melhorenvio-' + x.codigo, modo: 'melhorenvio', codigo: x.codigo, nome: x.nome || 'Melhor Envio', valor: x.valor, prazo: x.prazo, ok: true, desc: 'Pelo Melhor Envio' + (x.prazo ? ' · até ' + x.prazo + (x.prazo === 1 ? ' dia útil' : ' dias úteis') : '') }));
        if (!l.length) avisos.push('O Melhor Envio não tem opção para este CEP.');
      }).catch((e) => { console.error('melhor envio', e && e.message); avisos.push('Não foi possível consultar o Melhor Envio agora.'); })
    ].filter(Boolean));
  }
  if (d && d.semCidade && ((c.fixo.on && c.fixo.regras.some((q) => q.cidade)) || (c.gratis.on && c.gratis.regras.some((q) => q.cidade)))) avisos.push('Não conseguimos confirmar a cidade deste CEP agora.');
  const ordem = { gratis: 0, fixo: 1, correios: 2, melhorenvio: 3, retirada: 4 };
  ops.sort((a, b) => ordem[a.modo] - ordem[b.modo] || a.valor - b.valor);
  return { opcoes: ops, avisos, faltaCep };
}
async function freteOpcoes(req, env) {
  const b = await corpo(req), cep = soNum(b.cep);
  const grupos = await gruposFrete(env, Array.isArray(b.itens) ? b.itens : []);
  const d = cep.length === 8 ? await destinoDoCep(env, cep, grupos) : null;
  const saida = await Promise.all(grupos.map(async (g) => Object.assign({ k: g.k, titulos: Object.values(g.porAutor).flatMap((a) => a.titulos), autores: Object.values(g.porAutor).map((a) => a.nome).filter(Boolean) }, await opcoesDoGrupo(env, g, d))));
  return json({ ok: true, cep: d ? cep : '', uf: d ? d.uf : '', cidade: d ? d.cidade : '', grupos: saida });
}
// Pedido novo: refaz a conta com as escolhas do comprador e monta os envios (um por autor em cada grupo).
async function fecharFrete(env, p) {
  delete p.envios;
  if (!p.itens.some(ehFisico)) { p.frete = null; p.entrega = null; return; }
  const esc = p.frete && p.frete.modo === 'grupos' && p.frete.escolhas && typeof p.frete.escolhas === 'object' ? p.frete.escolhas : null;
  if (!esc) throw new Falha('A página está desatualizada. Recarregue o site e escolha a forma de entrega de novo.', 409);
  const grupos = await gruposFrete(env, p.itens), cep = soNum(p.entrega && p.entrega.cep);
  const d = cep.length === 8 ? await destinoDoCep(env, cep, grupos) : null;
  const prontos = await Promise.all(grupos.map(async (g) => {
    const k = String(esc[g.k] || ''), r = await opcoesDoGrupo(env, g, d, k.split('-')[0] || 'nenhum');
    const o = r.opcoes.find((x) => x.ok && x.k === k);
    if (!o) throw new Falha('A forma de entrega escolhida não está mais disponível' + (r.avisos[0] ? ' (' + r.avisos[0] + ')' : '') + '. Volte e escolha de novo.', 409);
    return { k: g.k, nivel: g.nivel, centro: g.centro, modo: o.modo, codigo: o.codigo || '', nome: o.nome, valor: o.valor, prazo: o.prazo || null, prazoTexto: o.prazoTexto || '', local: o.local || '', regiao: o.regiao || '', porAutor: g.porAutor };
  }));
  const soRetirada = prontos.every((g) => g.modo === 'retirada');
  if (soRetirada) p.entrega = null;
  else if (!d || !p.entrega.rua || !p.entrega.num || !p.entrega.cidade) throw new Falha('Informe o endereço de entrega completo.');
  const valor = centavos(prontos.reduce((a, g) => a + g.valor, 0));
  if (p.frete.valor != null && Math.abs(valor - Number(p.frete.valor)) > 0.009) throw new Falha('O valor do frete mudou para R$ ' + valor.toFixed(2).replace('.', ',') + '. Volte à entrega e confira.', 409);
  const prazos = prontos.map((g) => g.prazo).filter(Boolean);
  p.frete = { modo: 'grupos', nome: [...new Set(prontos.map((g) => g.nome))].join(' + '), valor, valorConferido: valor, prazo: prazos.length ? Math.max(...prazos) : null, local: prontos.map((g) => g.local).filter(Boolean).join(' | '), grupos: prontos };
  p.envios = prontos.flatMap((g) => Object.keys(g.porAutor).map((aid) => ({ k: g.k + '~' + aid, autorId: aid, autor: g.porAutor[aid].nome, livros: g.porAutor[aid].livros, titulos: g.porAutor[aid].titulos, centro: g.centro, modo: g.modo, nome: g.nome, prazo: g.prazo, prazoTexto: g.prazoTexto, local: g.local, rastreio: '', status: 'pendente' })));
}
function envioDoLivro(p, autorId, livroId) { return (p.envios || []).find((e) => e.autorId === String(autorId) && e.livros.includes(livroId)) || null; }
function resumoEnvio(e) { return e ? { k: e.k, modo: e.modo, nome: e.nome, prazo: e.prazo, prazoTexto: e.prazoTexto, local: e.local, centro: !!e.centro } : null; }
// Situação do pedido a partir dos envios: "enviado" quando todos saíram, "entregue" quando todos chegaram.
function statusDosEnvios(p) {
  const l = p.envios || []; if (!l.length) return '';
  if (l.every((e) => e.status === 'entregue')) return 'entregue';
  const saem = l.filter((e) => e.modo !== 'retirada');
  return saem.length && saem.every((e) => e.status !== 'pendente') ? 'enviado' : '';
}
// O que o painel do autor mostra do pedido que está no depósito: o número e a situação da nota.
function resumoDeposito(p, e) {
  if (!noDeposito(e)) return null;
  const n = e.deposito.nota || {}; return { numero: e.deposito.numero, nota: n.ok ? 'ok' : n.espera ? 'enviada' : notaDoSite(e) ? 'site' : n.parou ? 'recusada' : variosAutores(p, e) ? 'equipe' : '' };
}
// Copia o rastreio (e a entrega confirmada) para as linhas do pedido na conta de cada autor.
async function espelharEnvios(env, p) {
  for (const id of [...new Set((p.envios || []).map((e) => e.autorId).filter(Boolean))]) {
    const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(id).first(); if (!row) continue;
    const u = JSON.parse(row.dados); let mudou = false;
    (u.pedidos || []).forEach((x) => {
      if (x.pedidoId !== p.id) return;
      const e = envioDoLivro(p, id, String(x.id).slice(p.id.length + 1)); if (!e) return;
      if ((x.rastreio || '') !== e.rastreio) { x.rastreio = e.rastreio; mudou = true; }
      const dep = resumoDeposito(p, e); if (JSON.stringify(x.deposito || null) !== JSON.stringify(dep)) { if (dep) x.deposito = dep; else delete x.deposito; mudou = true; }
      if (e.status === 'entregue' && !['concluido', 'cancelado'].includes(x.status)) { x.status = 'concluido'; mudou = true; }
      if (e.status === 'enviado' && x.status === 'novo') { x.status = 'em_andamento'; mudou = true; }
    });
    if (mudou) await env.DB.prepare('UPDATE contas SET dados = ?, atualizado = ? WHERE id = ?').bind(JSON.stringify(u), agora(), id).run();
  }
}
// Código de rastreio digitado pelo vendedor (autorId) ou pela equipe (autorId = null).
const LIMPAR_RASTREIO = ['rastreioEventos', 'rastreioUltimo', 'rastreioAlerta', 'rastreioErro', 'melhorEnvio', 'etiquetaCancelada'];
async function informarRastreio(req, env, pedidoId, autorId) {
  const b = await corpo(req), cod = String(b.codigo || '').toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z0-9-]{6,40}$/.test(cod)) throw new Falha('Código de rastreio inválido. Use só letras e números, como está no comprovante.');
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(pedidoId).first();
  const p = row ? JSON.parse(row.dados) : null;
  const e = p && (p.envios || []).find((x) => x.k === b.envio && (autorId === null || x.autorId === String(autorId)));
  if (!e) throw new Falha('Pedido não encontrado.', 404);
  if (e.modo === 'retirada') throw new Falha('Este pedido é para retirada no local: não tem rastreio.');
  if (!['pago', 'enviado', 'entregue'].includes(p.status)) throw new Falha(p.status === 'cancelado' ? 'Este pedido foi cancelado.' : 'O pagamento deste pedido ainda não foi confirmado.', 409);
  if (e.status === 'entregue') throw new Falha('Este envio já foi entregue.', 409);
  // O código da etiqueta criada pelo site não prova a postagem: quem muda para "Enviado" é o rastreio dos Correios.
  if (e.prepostagem && e.prepostagem.codigo === cod) {
    if (e.rastreio !== cod) await mudarPedido(env, p.id, (x) => {
      const y = x.envios.find((z) => z.k === e.k); LIMPAR_RASTREIO.concat('informadoEm', 'informadoPor').forEach((k) => delete y[k]);
      y.rastreio = cod; y.status = 'pendente'; if (x.status === 'enviado' && !statusDosEnvios(x)) x.status = 'pago';
    });
    await atualizarRastreios(env, 1, p.id);
    const novo = JSON.parse((await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(p.id).first()).dados), y = novo.envios.find((z) => z.k === e.k);
    return json({ ok: true, pedido: autorId === null ? novo : undefined, status: novo.status, rastreio: cod, aguardando: y.status === 'pendente', postarAte: prazoEtiqueta(y) });
  }
  if (e.rastreio !== cod || e.status === 'pendente') {
    LIMPAR_RASTREIO.forEach((k) => delete e[k]);
    e.rastreio = cod; e.status = 'enviado'; e.informadoEm = agora(); e.informadoPor = autorId === null ? 'equipe' : 'vendedor';
    await mudarStatusAuto(env, p, statusDosEnvios(p), 'Código de rastreio informado');
    await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), p.id).run();
    await espelharEnvios(env, p);
    try { await emailRastreio(env, p, e); } catch (x) { console.error('email rastreio', x); }
  }
  return json({ ok: true, pedido: autorId === null ? p : undefined, status: p.status, rastreio: cod });
}
async function emailRastreio(env, p, e) {
  const para = (p.cliente && p.cliente.email) || p.leitorEmail; if (!para) return false;
  const nome = String((p.cliente && p.cliente.nome) || '').split(' ')[0];
  const link = ehCodigoCorreios(e.rastreio) ? 'https://rastreamento.correios.com.br/app/index.php' : 'https://app.melhorrastreio.com.br/app/melhorenvio/' + encodeURIComponent(e.rastreio);
  return enviarEmail(env, para, 'Seu pedido ' + p.id + ' foi enviado', emailPadrao(env, 'Seu livro está a caminho',
    '<p>Olá' + (nome ? ', ' + escHtml(nome) : '') + '! O envio de <strong>' + escHtml(e.titulos.join(', ')) + '</strong> (pedido ' + escHtml(p.id) + ') foi postado.</p><p>Código de rastreio: <strong>' + escHtml(e.rastreio) + '</strong></p>', { texto: 'Acompanhar entrega', link }));
}
// As linhas de pedido da conta são do servidor: a tela só pode mudar o status de cada uma.
function mesclarPedidos(atual, daTela, doAutor) {
  const novo = {}; (Array.isArray(daTela) ? daTela : []).forEach((x) => { if (x && x.id) novo[x.id] = x.status; });
  return (atual || []).map((x) => {
    const s = novo[x.id]; if (!s || s === x.status || !['novo', 'em_andamento', 'concluido', 'cancelado'].includes(s)) return x;
    if (doAutor && s === 'concluido' && x.envio && x.envio.modo === 'fixo' && !x.rastreio) throw new Falha('Informe o código de rastreio antes de concluir o pedido ' + x.pedidoId + '.', 409);
    return Object.assign({}, x, { status: s });
  });
}

// ---------------------------------------------------------------- avaliações dos compradores + Google
// O comprador avalia por um link próprio do pedido. A avaliação fica no site e, em seguida, a tela oferece
// o botão do Google Meu Negócio. O Google não aceita avaliação enviada por site: quem publica é o cliente.
// O botão aparece para todos, com qualquer nota (o Google proíbe pedir só a quem gostou).
function linkGoogle(v) {
  let u; try { u = new URL(String(v || '').trim()); } catch (e) { return ''; }
  return u.protocol === 'https:' && !u.username && (/^(g\.page|g\.co|maps\.app\.goo\.gl|share\.google)$/.test(u.hostname) || /^([a-z]+\.)?google\.com(\.br)?$/.test(u.hostname)) ? u.href.slice(0, 500) : '';
}
async function googleSalvo(env) { const r = await env.DB.prepare("SELECT dados FROM config WHERE chave = 'google'").first(); try { return linkGoogle(JSON.parse(r.dados).link); } catch (e) { return ''; } }
async function salvarGoogle(req, env) {
  const b = (await corpo(req)).dados || {}, antes = await lerConfigObj(env, 'google') || {}, v = texto('link' in b ? b.link : antes.link, 500).trim(), link = linkGoogle(v);
  if (v && !link) throw new Falha('Este não parece um link do Google. Copie em Perfil da Empresa > Pedir avaliações.');
  const d = { link, verificacao: 'verificacao' in b ? lerVerificacao(texto(b.verificacao, 500)) : antes.verificacao || '' };
  await gravarConfigObj(env, 'google', d); memoInicio = null; return json({ dados: d });
}
async function pedidoParaAvaliar(env, id, token) {
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(), p = row ? JSON.parse(row.dados) : null;
  if (!p || !p.avaliarToken || !igual(p.avaliarToken, token)) throw new Falha('Link de avaliação inválido.', 404);
  return p;
}
function podeAvaliar(p) { return p.status === 'entregue' || p.status === 'enviado' || (p.status === 'pago' && !(p.itens || []).some(ehFisico)); }
async function telaAvaliar(env, id, token) {
  const p = await pedidoParaAvaliar(env, id, token), vistos = {};
  const itens = (p.itens || []).filter((i) => i && i.autorId && i.livroId && i.tipo !== 'vale' && !vistos[i.livroId] && (vistos[i.livroId] = 1)).map((i) => ({ autorId: i.autorId, livroId: i.livroId, titulo: i.titulo, autor: i.autor }));
  return json({ ok: true, pedido: p.id, pode: podeAvaliar(p), feita: !!p.avaliadoEm, itens, google: await googleSalvo(env) });
}
async function gravarAvaliacao(req, env, id, token) {
  const p = await pedidoParaAvaliar(env, id, token);
  if (!podeAvaliar(p)) throw new Falha('Você poderá avaliar assim que o pedido for enviado.', 409);
  if (p.avaliadoEm) throw new Falha('Este pedido já foi avaliado. Obrigado!', 409);
  const b = await corpo(req), porAutor = {}, partes = String((p.cliente && p.cliente.nome) || 'Cliente').trim().split(/\s+/);
  const cliente = texto(partes[0] + (partes.length > 1 ? ' ' + partes[partes.length - 1][0] + '.' : ''), 60);
  for (const a of (Array.isArray(b.itens) ? b.itens : []).slice(0, 50)) {
    const i = (p.itens || []).find((x) => x && x.autorId && x.autorId === a.autorId && x.livroId === a.livroId), nota = Math.round(Number(a.nota));
    if (!i || !(nota >= 1 && nota <= 5) || (porAutor[i.autorId] || []).some((x) => x.livroId === i.livroId)) continue;
    (porAutor[i.autorId] = porAutor[i.autorId] || []).push({ id: 'av_' + rand(6), pedidoId: p.id, livroId: i.livroId, livro: texto(i.titulo, 120), cliente, nota, texto: texto(a.texto, 1000).trim(), data: agora() });
  }
  if (!Object.keys(porAutor).length) throw new Falha('Escolha de 1 a 5 estrelas.');
  for (const aid of Object.keys(porAutor)) {
    const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(aid).first(); if (!row) continue;
    const u = JSON.parse(row.dados); u.avaliacoes = porAutor[aid].concat(u.avaliacoes || []).slice(0, 2000);
    await env.DB.prepare('UPDATE contas SET dados = ?, atualizado = ? WHERE id = ?').bind(JSON.stringify(u), agora(), aid).run();
  }
  p.avaliadoEm = agora();
  await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), p.id).run();
  return json({ ok: true, google: await googleSalvo(env) }, 201);
}
function linkAvaliar(env, p) { return siteLivros(env) + '/livros.html?avaliar=' + p.id + '.' + p.avaliarToken; }
// E-mail "como foi sua compra?": uma vez por pedido, quando ele fica entregue. Quem chama grava o pedido.
async function pedirAvaliacao(env, p) {
  if (p.status !== 'entregue' || p.avaliacaoPedidaEm || p.avaliadoEm || !(p.itens || []).some((i) => i && i.autorId && i.tipo !== 'vale')) return;
  const para = (p.cliente && p.cliente.email) || p.leitorEmail; if (!para) return;
  if (!p.avaliarToken) p.avaliarToken = rand(12);
  const nome = String((p.cliente && p.cliente.nome) || '').split(' ')[0];
  try {
    if (await enviarEmail(env, para, 'Como foi sua compra na Soluções Omega?', emailPadrao(env, 'Conte como foi sua compra', '<p>Olá' + (nome ? ', ' + escHtml(nome) : '') + '! Seu pedido <strong>' + escHtml(p.id) + '</strong> foi entregue. Sua opinião ajuda outros leitores e os autores.</p>', { texto: 'Avaliar minha compra', link: linkAvaliar(env, p) }))) p.avaliacaoPedidaEm = agora();
  } catch (e) { console.error('pedir avaliacao', e); }
}
async function adminLinkAvaliar(env, id) {
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(); if (!row) throw new Falha('Pedido não encontrado.', 404);
  const p = JSON.parse(row.dados);
  if (!p.avaliarToken) { p.avaliarToken = rand(12); await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), id).run(); }
  return json({ ok: true, link: linkAvaliar(env, p), pode: podeAvaliar(p), feita: !!p.avaliadoEm });
}
async function adminAvaliacao(req, env, contaId, avId) {
  const b = await corpo(req), row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(contaId).first();
  const u = row ? JSON.parse(row.dados) : null, a = u && (u.avaliacoes || []).find((x) => x.id === avId);
  if (!a) throw new Falha('Avaliação não encontrada.', 404);
  a.oculta = !!b.oculta;
  await env.DB.prepare('UPDATE contas SET dados = ?, atualizado = ? WHERE id = ?').bind(JSON.stringify(u), agora(), contaId).run();
  return json({ ok: true, avaliacoes: u.avaliacoes });
}

// ---------------------------------------------------------------- rastreio automático (Correios + Melhor Envio)
// A cada 2 horas (Cron Trigger do wrangler.toml) o Worker consulta o rastreio dos pedidos
// enviados e muda o status sozinho: postado = "enviado", entregue = "entregue".
// O status do pedido na tela do autor acompanha (pago/enviado = Em andamento, entregue = Concluído).
// Correios: usa as variáveis CORREIOS_* que já existem.
// Melhor Envio (opcional): MELHOR_ENVIO_TOKEN (token gerado no painel do Melhor Envio, com leitura de etiquetas)
//   e, para o webhook, MELHOR_ENVIO_SECRET (o "secret" do aplicativo na Área Dev).
//   Webhook: https://livros.solucoesomega.com.br/api/melhorenvio/webhook
const PARA_AUTOR_ST = { aguardando_pagamento: 'novo', pago: 'em_andamento', enviado: 'em_andamento', entregue: 'concluido', cancelado: 'cancelado' };
const ORDEM_ST = { aguardando_pagamento: 0, pago: 1, enviado: 2, entregue: 3 };
function ehCodigoCorreios(c) { return /^[A-Z]{2}\d{9}[A-Z]{2}$/.test(String(c || '')); }
function meBase(env) { return /sandbox/i.test(String(env.MELHOR_ENVIO_AMBIENTE || '')) ? 'https://sandbox.melhorenvio.com.br' : 'https://melhorenvio.com.br'; }

// Muda o status (só para a frente; nunca mexe em cancelado) e atualiza a cópia do pedido na conta de cada autor.
async function mudarStatusAuto(env, p, novo, motivo) {
  if (!novo || p.status === novo || !['pago', 'enviado'].includes(p.status)) return false;
  if ((ORDEM_ST[novo] || 0) <= (ORDEM_ST[p.status] || 0)) return false;
  p.status = novo; p.statusAuto = { status: novo, motivo: String(motivo || '').slice(0, 200), em: agora() };
  if (novo === 'entregue') await pedirAvaliacao(env, p);
  const autores = [...new Set((p.itens || []).filter((i) => i && i.autorId && i.tipo !== 'vale').map((i) => String(i.autorId)))];
  for (const id of autores) {
    try {
      const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(id).first();
      if (!row) continue;
      const u = JSON.parse(row.dados); let mudou = false;
      (u.pedidos || []).forEach((x) => { if (x.pedidoId === p.id && PARA_AUTOR_ST[novo] && x.status !== PARA_AUTOR_ST[novo] && !['concluido', 'cancelado'].includes(x.status)) { x.status = PARA_AUTOR_ST[novo]; x.rastreio = p.rastreio || x.rastreio; mudou = true; } });
      if (mudou) await env.DB.prepare('UPDATE contas SET dados = ?, atualizado = ? WHERE id = ?').bind(JSON.stringify(u), agora(), id).run();
    } catch (e) { console.error('status autor', id, e); }
  }
  return true;
}

// Correios: lê os eventos e decide o status.
async function rastrearCorreiosPedido(env, p) {
  const r = await correiosRastro(env, p.rastreio);
  if (!r.ok) return { erro: r.ligado === false ? 'Correios não configurado.' : (r.erro || 'Sem resposta.') };
  const ev = r.eventos || [];
  p.rastreioEventos = ev.slice(0, 8); p.rastreioUltimo = ev[0] || null;
  const entregue = ev.find((e) => /entregue ao destinat/i.test(e.descricao || ''));
  const devolvido = ev.find((e) => /entregue ao remetente|devolvid/i.test(e.descricao || ''));
  if (devolvido && !entregue) p.rastreioAlerta = devolvido.descricao;
  if (entregue) return { novo: 'entregue', motivo: 'Correios: ' + entregue.descricao };
  // "Etiqueta emitida" e "Etiqueta cancelada" são registros da pré-postagem: o pacote ainda não foi postado.
  const postado = ev.filter((e) => !eventoDeEtiqueta(e));
  p.etiquetaCancelada = !postado.length && ev.some((e) => /cancelad|expirad/i.test(e.descricao || ''));
  if (postado.length) return { novo: 'enviado', motivo: 'Correios: ' + (postado[0].descricao || 'objeto postado') };
  return ev.length ? { soEtiqueta: true } : {};
}
// Último dia para postar a etiqueta criada pelo site (AAAA-MM-DD). Os Correios cancelam a que não é postada em 15 dias corridos.
function prazoEtiqueta(e) {
  const pre = e && e.prepostagem; if (!pre || !pre.codigo || pre.codigo !== e.rastreio) return '';
  const a = /^(\d{4}-\d{2}-\d{2})/.exec(pre.prazo || ''), b = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(pre.prazo || ''), lido = a ? a[1] : b ? b[3] + '-' + b[2] + '-' + b[1] : '';
  const em = Date.parse(pre.em || ''), dia = (n) => new Date(em - 108e5 + n * 864e5).toISOString().slice(0, 10);
  return isNaN(em) || (lido >= dia(0) && lido <= dia(60)) ? lido : dia(15);
}
// A etiqueta criada pelo site foi cancelada pelos Correios (ou venceu sem postagem) e ainda não foi trocada por outra.
function etiquetaMorta(e) {
  const pre = e && e.prepostagem;
  if (!pre || !pre.codigo || pre.codigo !== e.rastreio || e.status === 'entregue') return false;
  if (e.status === 'pendente' && prazoEtiqueta(e) && hojeBrasil() > prazoEtiqueta(e)) return true;
  return e.etiquetaCancelada === undefined ? /^\s*etiqueta\b.*(cancelad|expirad)/i.test((e.rastreioUltimo && e.rastreioUltimo.descricao) || '') : !!e.etiquetaCancelada;
}
// Envio marcado como "Enviado" (por versões antigas ou pelo botão "Salvar código"), mas o rastreio só mostra a etiqueta do
// próprio site: o pacote não foi postado, então volta para "aguardando postagem".
function desfazerEnviado(p, e) {
  const morta = etiquetaMorta(e);
  if (!e.prepostagem || e.prepostagem.codigo !== e.rastreio || e.status !== 'enviado') return;
  e.status = 'pendente'; delete e.informadoPor; delete e.informadoEm;
  if (p.status === 'enviado' && !statusDosEnvios(p)) {
    p.status = 'pago'; p.statusAuto = { status: 'pago', motivo: morta ? 'Etiqueta cancelada pelos Correios' : 'Etiqueta ainda não postada nos Correios', em: agora() };
  }
}
function eventoDeEtiqueta(e) { return /^\s*etiqueta\b/i.test(e.descricao || ''); }

// Melhor Envio: procura a etiqueta pelo código (protocolo, rastreio ou id) e lê o status.
const ME_ST = { posted: 'enviado', delivered: 'entregue' };
const ME_TXT = { pending: 'Etiqueta pendente', released: 'Etiqueta paga', generated: 'Etiqueta gerada', received: 'Recebido pela transportadora', posted: 'Postado', delivered: 'Entregue', canceled: 'Etiqueta cancelada', cancelled: 'Etiqueta cancelada', undelivered: 'Não entregue', paused: 'Pausado', suspended: 'Suspenso' };
function aplicarMelhorEnvio(p, o, origem) {
  const st = String(o.status || '').toLowerCase();
  p.melhorEnvio = { id: o.id || (p.melhorEnvio && p.melhorEnvio.id) || '', protocol: o.protocol || '', tracking: o.tracking || '', self_tracking: o.self_tracking || '', status: st, tracking_url: o.tracking_url || '', em: agora() };
  const data = o.delivered_at || o.posted_at || o.updated_at || agora();
  p.rastreioUltimo = { data, descricao: 'Melhor Envio: ' + (ME_TXT[st] || st || 'atualizado'), local: '' };
  if (st === 'undelivered') p.rastreioAlerta = 'Melhor Envio: não entregue';
  return ME_ST[st] ? { novo: ME_ST[st], motivo: origem + ': ' + (ME_TXT[st] || st) } : {};
}
async function rastrearMelhorEnvioPedido(env, p) {
  if (!env.MELHOR_ENVIO_TOKEN) return { erro: 'MELHOR_ENVIO_TOKEN não configurado.' };
  const q = (p.melhorEnvio && p.melhorEnvio.id) || p.rastreio;
  const res = await fetch(meBase(env) + '/api/v2/me/orders/search?q=' + encodeURIComponent(q), {
    headers: { Accept: 'application/json', Authorization: 'Bearer ' + env.MELHOR_ENVIO_TOKEN, 'User-Agent': 'Solucoes Omega Livros (' + (env.EMAIL_REMETENTE || 'contato') + ')' }
  });
  let d = null; try { d = await res.json(); } catch (e) {}
  if (!res.ok) return { erro: 'Melhor Envio respondeu ' + res.status + (d && d.message ? ': ' + d.message : '') };
  const lista = Array.isArray(d) ? d : (d && Array.isArray(d.data) ? d.data : (d && d.id ? [d] : []));
  const cod = String(p.rastreio || '').toUpperCase();
  const o = lista.find((x) => [x.id, x.protocol, x.tracking, x.self_tracking, x.authorization_code].some((v) => v && String(v).toUpperCase() === cod)) || lista.find((x) => p.melhorEnvio && p.melhorEnvio.id && x.id === p.melhorEnvio.id);
  if (!o) return { erro: 'Etiqueta não encontrada no Melhor Envio.' };
  return aplicarMelhorEnvio(p, o, 'Melhor Envio');
}

// Passa pelos pedidos com código de rastreio que ainda não foram entregues.
// Pedidos novos têm um rastreio por envio; os antigos, um só no próprio pedido.
function alvosRastreio(p) { return Array.isArray(p.envios) ? p.envios.filter((e) => e.rastreio && e.status !== 'entregue') : (p.rastreio ? [p] : []); }
async function consultarRastreio(env, alvo) {
  try {
    if (ehCodigoCorreios(alvo.rastreio) && correiosLigado(env)) return await rastrearCorreiosPedido(env, alvo);
    if (env.MELHOR_ENVIO_TOKEN) return await rastrearMelhorEnvioPedido(env, alvo);
    return { erro: ehCodigoCorreios(alvo.rastreio) ? 'Correios não configurado.' : 'Código do Melhor Envio: configure MELHOR_ENVIO_TOKEN.' };
  } catch (e) { return { erro: String(e && e.message || e) }; }
}
async function atualizarRastreios(env, limite, so) {
  const rows = (await env.DB.prepare('SELECT id, dados FROM pedidos').all()).results || [];
  const res = { verificados: 0, mudaram: [], erros: [], canceladas: [] };
  const fila = rows.map((r) => { try { return JSON.parse(r.dados); } catch (e) { return null; } })
    .filter((p) => p && (!so || p.id === so) && ['pago', 'enviado'].includes(p.status) && alvosRastreio(p).length)
    .sort((a, b) => String(a.rastreioConsultado || '').localeCompare(String(b.rastreioConsultado || '')))
    .slice(0, limite || 10);
  for (const lido of fila) {
    const consultas = [];
    for (const alvo of alvosRastreio(lido).slice(0, 5)) consultas.push({ alvo, r: await consultarRastreio(env, alvo) });
    // Relê o pedido antes de gravar: a consulta demora e o ADM pode ter mexido nele nesse meio tempo.
    const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(lido.id).first();
    if (!row) continue;
    const p = JSON.parse(row.dados), antes = p.status;
    res.verificados++; p.rastreioConsultado = agora();
    for (const { alvo, r } of consultas) {
      const e = Array.isArray(p.envios) ? p.envios.find((x) => x.k === alvo.k) : p;
      if (!e || String(e.rastreio || '') !== String(alvo.rastreio)) continue;
      ['rastreioEventos', 'rastreioUltimo', 'rastreioAlerta', 'melhorEnvio', 'etiquetaCancelada'].forEach((k) => { if (alvo[k] !== undefined) e[k] = alvo[k]; });
      if (r.erro && (e.prepostagem || e.deposito) && e.status === 'pendente') continue;   // registrado, mas ainda não postado
      if (r.erro) { e.rastreioErro = r.erro; res.erros.push(p.id + ': ' + r.erro); } else delete e.rastreioErro;
      await aplicarStatusRastreio(env, p, e, r);
    }
    if (antes !== p.status) res.mudaram.push(p.id + ': ' + antes + ' → ' + p.status);
    if ((p.envios || []).some((e) => etiquetaMorta(e))) res.canceladas.push(p.id);
    await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), p.id).run();
    await espelharEnvios(env, p);
  }
  return res;
}

async function aplicarStatusRastreio(env, p, e, r) {
  if (r.soEtiqueta && e !== p) desfazerEnviado(p, e);
  if (!r.novo) return;
  if (e === p) { await mudarStatusAuto(env, p, r.novo, r.motivo); return; }
  const era = e.status;
  if (e.status !== 'entregue') e.status = r.novo;
  // Código criado pela pré-postagem ou pelo depósito: o comprador só é avisado quando o pacote é postado de verdade.
  if ((e.prepostagem || e.deposito) && era === 'pendente' && e.status === 'enviado') { try { await emailRastreio(env, p, e); } catch (x) { console.error('email rastreio', x); } }
  await mudarStatusAuto(env, p, statusDosEnvios(p), r.motivo);
}

// Webhook do Melhor Envio (order.posted, order.delivered...). Confere a assinatura X-ME-Signature
// (HMAC-SHA256 do corpo com o secret do aplicativo). Sem MELHOR_ENVIO_SECRET o aviso é ignorado.
async function webhookMelhorEnvio(req, env) {
  const bruto = await req.text();
  if (!env.MELHOR_ENVIO_SECRET) return json({ ok: true, ignorado: 'MELHOR_ENVIO_SECRET não configurado' });
  {
    const chave = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.MELHOR_ENVIO_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', chave, new TextEncoder().encode(bruto)));
    const b64 = btoa(String.fromCharCode(...sig)), hex = [...sig].map((x) => x.toString(16).padStart(2, '0')).join('');
    const veio = String(req.headers.get('X-ME-Signature') || '').trim();
    if (veio !== b64 && veio.toLowerCase() !== hex) return json({ ok: false, erro: 'assinatura' }, 401);
  }
  let b = {}; try { b = JSON.parse(bruto); } catch (e) { return json({ ok: true, ignorado: 'json' }); }
  const o = b.data || {}, ev = String(b.event || '');
  if (!o.status && ev.startsWith('order.')) o.status = ev.slice(6);
  const chaves = [o.id, o.protocol, o.tracking, o.self_tracking].filter(Boolean).map((v) => String(v).toUpperCase());
  if (!chaves.length) return json({ ok: true, ignorado: 'sem codigo' });
  const rows = (await env.DB.prepare('SELECT id, dados FROM pedidos').all()).results || [];
  for (const row of rows) {
    let p; try { p = JSON.parse(row.dados); } catch (e) { continue; }
    const e = (Array.isArray(p.envios) ? p.envios : [p]).find((x) => { const me = x.melhorEnvio || {}; return [x.rastreio, me.id, me.protocol, me.tracking, me.self_tracking].filter(Boolean).some((v) => chaves.includes(String(v).toUpperCase())); });
    if (!e) continue;
    const r = aplicarMelhorEnvio(e, o, 'Melhor Envio (aviso)');
    p.rastreioConsultado = agora();
    await aplicarStatusRastreio(env, p, e, r);
    await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), p.id).run();
    await espelharEnvios(env, p);
    return json({ ok: true, pedido: p.id, status: p.status });
  }
  return json({ ok: true, ignorado: 'pedido não encontrado' });
}


// ---------------------------------------------------------------- conta do leitor
// O leitor cria a conta na hora da compra (e-mail + senha). Os e-books pagos ficam
// ligados a esse e-mail e aparecem em "Meus livros" na página de Livros.
function limpaEmail(e) { return String(e || '').trim().toLowerCase().slice(0, 160); }
async function novaSessaoLeitor(env, email) {
  const token = rand(32);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessoes_leitor WHERE expira < ?').bind(Date.now()),
    env.DB.prepare('INSERT INTO sessoes_leitor (token, email, expira) VALUES (?, ?, ?)').bind(await sha(token), email, Date.now() + 90 * 864e5)
  ]);
  return token;
}
function leitorPublico(row) { const d = JSON.parse(row.dados || '{}'); return { email: row.email, nome: d.nome || '', whats: d.whats || '' }; }
async function leitorCadastro(req, env) {
  await limitar(env, 'lcad:' + ip(req), 10, 3600, 'Muitos cadastros a partir desta conexão. Tente mais tarde.');
  const b = await corpo(req), email = limpaEmail(b.email), senha = String(b.senha || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Falha('E-mail inválido.');
  if (senha.length < 6) throw new Falha('A senha precisa ter pelo menos 6 caracteres.');
  if (await env.DB.prepare('SELECT 1 FROM leitores WHERE email = ?').bind(email).first()) throw new Falha('Este e-mail já tem conta. Use "Já tenho conta" e entre com a sua senha.', 409);
  const dados = { nome: texto(b.nome, 120), whats: texto(b.whats, 30) };
  await env.DB.prepare('INSERT INTO leitores (email, pwd, dados, criado) VALUES (?, ?, ?, ?)').bind(email, await hashNovo(senha), JSON.stringify(dados), agora()).run();
  try { await emailBoasVindasLeitor(env, email, dados.nome); } catch (e) { console.error('boas-vindas leitor', e); }
  return json({ token: await novaSessaoLeitor(env, email), leitor: { email, nome: dados.nome, whats: dados.whats } }, 201);
}
async function leitorLogin(req, env) {
  const b = await corpo(req), email = limpaEmail(b.email);
  await limitar(env, 'llog:' + email, 5, 30, 'Muitas tentativas. Aguarde 30 segundos e tente de novo.', true);
  const row = await env.DB.prepare('SELECT email, pwd, dados FROM leitores WHERE email = ?').bind(email).first();
  if (!row || !(await conferirSenha(env, { id: null, pwd: row.pwd }, String(b.senha || '')))) throw new Falha('E-mail ou senha incorretos.', 401);
  await env.DB.prepare('DELETE FROM tentativas WHERE chave = ?').bind('llog:' + email).run();
  return json({ token: await novaSessaoLeitor(env, email), leitor: leitorPublico(row) });
}
async function leitorPorToken(env, t) {
  if (!t) return null;
  const s = await env.DB.prepare('SELECT email, expira FROM sessoes_leitor WHERE token = ?').bind(await sha(String(t))).first();
  if (!s || s.expira < Date.now()) return null;
  const row = await env.DB.prepare('SELECT email, dados FROM leitores WHERE email = ?').bind(s.email).first();
  return row ? leitorPublico(row) : null;
}
async function leitorDaSessao(req, env) {
  const l = await leitorPorToken(env, bearer(req));
  if (!l) throw new Falha('Entre novamente na sua conta.', 401);
  return l;
}
async function livrosDoLeitor(env, email) {
  const rs = await env.DB.prepare('SELECT codigo FROM leitor_chaves WHERE email = ? ORDER BY criado DESC LIMIT 200').bind(email).all();
  const out = [];
  for (const r of rs.results || []) {
    const l = await lerLeitura(env, r.codigo);
    if (!l || l.status !== 'ativa') continue;
    out.push({ codigo: l.codigo, titulo: l.titulo || '', autor: l.autor || '', formato: l.formato || 'ebook', pedidoId: l.pedidoId || '', criado: l.criado || '' });
  }
  return out;
}

// ---------------------------------------------------------------- pagamento online (InfinitePay)
// Docs: https://www.infinitepay.io/checkout-documentacao — o webhook não tem assinatura,
// por isso todo aviso é conferido em /payment_check antes de liberar qualquer coisa.
function siteLivros(env) { return String(env.SITE_LIVROS || 'https://livros.solucoesomega.com.br').replace(/\/+$/, ''); }
function cfgDe(lista, nome) { const pre = 'cfg:frete-' + nome + '='; const x = (lista || []).find((s) => String(s).indexOf(pre) === 0); return x == null ? null : String(x).slice(pre.length); }
// Estoque zero é esgotado: confere no banco, antes de gravar o pedido, se há unidades suficientes de cada livro físico.
async function conferirEstoque(env, p) {
  const contas = {};
  for (const i of p.itens) {
    if (!i || i.tipo === 'vale' || !i.autorId || !i.livroId) continue;
    if (!contas[i.autorId]) { const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(i.autorId).first(); contas[i.autorId] = row ? JSON.parse(row.dados) : {}; }
    const l = (contas[i.autorId].livros || []).find((x) => x.id === i.livroId);
    if (!l) continue;
    const fmt = i.formato || l.formato || 'fisico';
    const qtd = Math.max(1, Math.min(999, parseInt(i.qty, 10) || 1));
    if (fmt === 'fisico' && typeof l.estoque === 'number' && (l.estoque <= 0 || qtd > l.estoque)) {
      throw new Falha('Sem estoque suficiente: ' + (l.titulo || i.titulo) + (l.estoque > 0 ? ' (restam ' + l.estoque + ')' : ' (esgotado)') + '. Tire do carrinho ou use "Avise-me quando disponível".', 409);
    }
  }
}
async function totalDoServidor(env, p) {
  // Recalcula o total com os preços do banco: a tela pode ter sido alterada.
  let soma = 0, fisico = 0;
  const contas = {};
  for (const i of p.itens) {
    const qtd = Math.max(1, Math.min(999, parseInt(i.qty, 10) || 1));
    if (i.tipo === 'vale') { const v = Math.round((Number(i.preco) || 0) * 100) / 100; if (!(v >= 10 && v <= 200)) return { ok: false, aviso: 'Vale presente fora do limite.' }; soma += v * qtd; continue; }
    if (!i.autorId || !i.livroId) return { ok: false, aviso: 'Livro de exemplo não pode ser pago online.' };
    if (!contas[i.autorId]) { const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(i.autorId).first(); contas[i.autorId] = row ? JSON.parse(row.dados) : {}; }
    const l = (contas[i.autorId].livros || []).find((x) => x.id === i.livroId);
    if (!l) return { ok: false, aviso: 'Livro não encontrado: ' + (i.titulo || i.livroId) };
    const fmt = i.formato || l.formato || 'fisico';
    // O estoque não entra aqui: ele é conferido antes de gravar o pedido (conferirEstoque) e já saiu baixado.
    // Conferir de novo recusaria o pagamento de quem comprou a última unidade.
    const pr = l.formatos && l.formatos[fmt] && Number(l.formatos[fmt].preco) > 0 ? Number(l.formatos[fmt].preco) : Number(l.preco) || 0;
    soma += pr * qtd;
    if (fmt !== 'ebook' && fmt !== 'audio') fisico += pr * qtd;
  }
  let frete = 0;
  if (p.frete && p.entrega !== undefined && fisico > 0) {
    const cfg = await env.DB.prepare("SELECT dados FROM config WHERE chave = 'ocultos'").first();
    const lista = cfg ? JSON.parse(cfg.dados) : [];
    const modo = p.frete.modo;
    if (modo === 'grupos') { if (p.frete.valorConferido == null) return { ok: false, aviso: 'Frete sem conferência.' }; frete = Number(p.frete.valorConferido) || 0; }
    else if (modo === 'combinar') return { ok: false, aviso: 'Frete a combinar: pagamento pelo WhatsApp.' };
    if (modo === 'correios') { if (p.frete.valorConferido == null) return { ok: false, aviso: 'Frete dos Correios sem conferência.' }; frete = Number(p.frete.valorConferido); }
    else if (modo === 'fixo') frete = parseFloat(cfgDe(lista, 'fixo')) || 0;
    else if (modo === 'gratis') { const min = parseFloat(cfgDe(lista, 'gratis')) || 0; if (cfgDe(lista, 'gratis') === null || fisico < min) return { ok: false, aviso: 'Frete grátis não se aplica.' }; }
    else if (modo === 'retirada') { if (cfgDe(lista, 'retirada') === null) return { ok: false, aviso: 'Retirada desativada.' }; }
  }
  const vale = p.vale && p.vale.valor ? Number(p.vale.valor) : 0;   // já conferido e abatido pelo servidor
  const cupom = p.cupom && p.cupom.desconto ? Number(p.cupom.desconto) : 0;   // calculado pelo servidor em cupomDoPedido
  const total = Math.max(0, Math.round((soma + frete - cupom - vale) * 100) / 100);
  return { ok: true, total, aviso: Math.abs(total - Number(p.total || 0)) > 0.009 ? 'Total da tela (' + p.total + ') diferente do conferido (' + total + ').' : '' };
}
function ipHandle(env) { return String(env.INFINITEPAY_HANDLE || '').replace(/^\$/, '').replace(/\s+/g, '').trim(); }
function ipChave(env) { return String(env.INFINITEPAY_API_KEY || '').trim(); }
function temInfinitePay(env) { return !!(ipHandle(env) || ipChave(env)); }
function ipHeaders(env) { const h = { 'Content-Type': 'application/json', 'Accept': 'application/json' }; if (ipChave(env)) h['X-Api-Key'] = ipChave(env); return h; }
async function criarLinkInfinitePay(env, p, total) {
  const c = p.cliente || {}, e = p.entrega || null;
  const fone = soNum(c.whats);
  const corpoReq = {
    order_nsu: p.id,
    items: [{ quantity: 1, price: Math.round(total * 100), description: ('Pedido ' + p.id + ' — Soluções Omega Livros').slice(0, 120) }],
    redirect_url: siteLivros(env) + '/livros.html?pedido=' + encodeURIComponent(p.id),
    webhook_url: siteLivros(env) + '/api/infinitepay/webhook',
    customer: { name: texto(c.nome, 120), email: texto(c.email, 160), phone_number: fone.length >= 10 ? '+55' + fone.replace(/^55(?=\d{10,11}$)/, '') : undefined }
  };
  // Com chave de API a InfinitePay identifica a conta pela chave: a tag não vai, para não misturar contas.
  if (ipHandle(env) && !ipChave(env)) corpoReq.handle = ipHandle(env);
  Object.keys(corpoReq.customer).forEach((k) => { if (!corpoReq.customer[k]) delete corpoReq.customer[k]; });
  if (!Object.keys(corpoReq.customer).length) delete corpoReq.customer;
  if (e && e.cep) corpoReq.address = { cep: soNum(e.cep), street: texto(e.rua, 120), number: texto(e.num, 20), neighborhood: texto(e.bairro, 80), city: texto(e.cidade, 80), state: texto(e.uf, 2), complement: texto(e.comp, 80) };
  const res = await fetch('https://api.checkout.infinitepay.io/links', { method: 'POST', headers: ipHeaders(env), body: JSON.stringify(corpoReq) });
  const txt = await res.text().catch(() => '');
  let d = {}; try { d = JSON.parse(txt); } catch (x) {}
  const link = d.url || d.link || d.checkout_url || (d.data && (d.data.url || d.data.link)) || '';
  if (!res.ok || !link) {
    const bruto = (txt || JSON.stringify(d)).replace(/\s+/g, ' ').slice(0, 320);
    const conta = (ipChave(env) ? 'chave de API ' + ipChave(env).slice(0, 9) + '…' : 'InfiniteTag "' + (corpoReq.handle || '') + '", sem chave de API');
    console.error('InfinitePay /links', res.status, conta, bruto);
    if (/external_checkout_not_enabled/i.test(bruto)) throw new Error('A InfinitePay respondeu que o checkout integrado não está ativo para a conta usada (' + conta + '). Isso acontece quando: a InfiniteTag não é exatamente a da conta de negócios (CNPJ) onde a opção foi ligada; a opção foi ligada em outra conta (ex.: a pessoa física); ou a chave de API é de outra conta. Resposta: ' + bruto);
    if (res.status === 403) throw new Error('A InfinitePay recusou (403): a chave de API e a InfiniteTag são de contas diferentes (' + conta + '). Resposta: ' + bruto);
    if (res.status === 404 || /handle|not.?found|infinite.?tag/i.test(bruto)) throw new Error('A InfinitePay não reconheceu a conta (' + conta + '). Confira INFINITEPAY_HANDLE no Worker (sem o $). Resposta: ' + bruto);
    throw new Error('InfinitePay recusou o link (' + res.status + ', ' + conta + '): ' + bruto);
  }
  return link;
}
// Teste do Painel ADM: cria um link real de R$ 1,00 (não cobra nada; só vira cobrança se alguém pagar).
async function infinitePayTeste(env) {
  if (!temInfinitePay(env)) return json({ ok: false, erro: 'INFINITEPAY_HANDLE (ou INFINITEPAY_API_KEY) não está definido neste Worker. Confira em Settings → Variables and Secrets e faça um novo deploy.' });
  try {
    const link = await criarLinkInfinitePay(env, { id: 'TESTE' + String(Date.now()).slice(-6), cliente: {} }, 1);
    return json({ ok: true, handle: ipHandle(env), chave: !!ipChave(env), versao: VERSAO_WORKER, link });
  } catch (e) { return json({ ok: false, handle: ipHandle(env), chave: !!ipChave(env), versao: VERSAO_WORKER, erro: String(e && e.message || e) }); }
}
async function webhookInfinitePay(req, env) {
  let b = {};
  try { b = await req.json(); } catch (e) { return json({ erro: 'json' }, 400); }
  const id = String(b.order_nsu || '');
  if (!/^OM[\w]{5,20}$/.test(id)) return json({ ok: true, ignorado: true });
  const tarefa = confirmarPagamento(env, id, b.invoice_slug || b.slug, b.transaction_nsu, b).catch((e) => console.error('webhook', e));
  if (env.__ctx && env.__ctx.waitUntil) { env.__ctx.waitUntil(tarefa); return json({ ok: true }); }
  await tarefa; return json({ ok: true });
}
function resumoPagamento(p) { return { ok: true, pago: /pago|enviado|entregue/.test(p.status), status: p.status, livros: (p.leituras || []).map((x) => ({ codigo: x.codigo, titulo: x.titulo, formato: x.formato })), email: !!p.emailEnviado }; }
async function gravarPedido(env, p) { await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), p.id).run(); }
async function confirmarPagamento(env, id, slug, transacao, aviso) {
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?1 UNION ALL SELECT dados FROM pedidos_excluidos WHERE id = ?1').bind(id).first();
  if (!row) return { ok: false, erro: 'Pedido não encontrado.' };
  const p = JSON.parse(row.dados);
  if (!temInfinitePay(env) || !slug || !transacao || jaRegistrado(p, transacao)) return resumoPagamento(p);
  const res = await fetch('https://api.checkout.infinitepay.io/payment_check', {
    method: 'POST', headers: ipHeaders(env),
    body: JSON.stringify({ handle: ipChave(env) ? undefined : (ipHandle(env) || undefined), order_nsu: id, transaction_nsu: String(transacao), slug: String(slug) })
  });
  const d = await res.json().catch(() => ({}));
  if (!(d && d.success && d.paid)) return resumoPagamento(p);
  return liquidarPedido(env, id, { gateway: 'infinitepay', centavos: Number(d.amount) || 0, valor: (Number(d.paid_amount || d.amount) || 0) / 100, metodo: d.capture_method || '', parcelas: d.installments || 1, transacao: String(transacao), slug: String(slug), recibo: (aviso && aviso.receipt_url) || '' });
}
function jaRegistrado(p, transacao) { const o = p.pagamentoOnline || {}; return !!o.pago && (!o.transacao || o.transacao === String(transacao)); }
// Registra um pagamento já conferido no gateway e libera o pedido uma única vez, mesmo que o aviso
// e a volta do comprador cheguem ao mesmo tempo (só grava se ninguém mexeu no pedido no meio).
async function liquidarPedido(env, id, pg) {
  let p = null;
  for (let t = 0; ; t++) {
    const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first();
    if (!row) { if (t < 4 && await restaurarExcluido(env, id)) continue; return { ok: false, erro: 'Pedido não encontrado.' }; }
    p = JSON.parse(row.dados);
    if (/pago|enviado|entregue/.test(p.status)) {
      // Pago de novo por outro link: a equipe precisa devolver um dos dois.
      const o = p.pagamentoOnline || {}, dup = p.pagamentosDuplicados || [];
      if (o.pago && o.transacao && o.transacao !== pg.transacao && !dup.some((x) => x.transacao === pg.transacao)) { p.pagamentosDuplicados = dup.concat({ gateway: pg.gateway, transacao: pg.transacao, valor: pg.valor, em: agora() }); await gravarPedido(env, p); }
      return resumoPagamento(p);
    }
    const esperado = Math.round(Number(p.totalServidor || 0) * 100);
    if (esperado && pg.centavos < esperado) { p.pagamentoErro = 'Valor pago menor que o pedido (' + pg.centavos + ' < ' + esperado + ').'; await gravarPedido(env, p); return resumoPagamento(p); }
    var voltou = p.status === 'cancelado', jaDev = !!p.estoqueDevolvido;
    if (voltou) { p.pagoDepoisDeCancelado = agora(); p.estoqueDevolvido = false; ['canceladoEm', 'canceladoPor', 'canceladoMotivo'].forEach((k) => delete p[k]); }
    p.status = 'pago'; p.pagoEm = agora(); delete p.pagamentoErro;
    const { centavos: _c, ...dados } = pg;
    p.pagamentoOnline = Object.assign({}, p.pagamentoOnline || {}, dados, { pago: true });
    const g = await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ? AND dados = ?').bind(JSON.stringify(p), id, row.dados).run();
    if (g.meta && g.meta.changes === 0) { if (t < 4) continue; throw new Error('Pedido ' + id + ' ocupado; o aviso será repetido.'); }
    break;
  }
  // Pagou pelo link antigo depois de cancelar: o pedido volta a valer, o livro sai de novo do estoque e o ADM é avisado.
  if (voltou) { const faltou = await estoqueDoPedido(env, p, false, jaDev), okVale = await valesDaReativacao(env, p); if (faltou.length) p.avisoTotal = 'Sem estoque para: ' + faltou.join(', ') + '.'; if (!okVale) p.avisoTotal = ((p.avisoTotal || '') + ' O vale presente deste pedido já não tinha saldo.').trim(); }
  await ativarVales(env, p);
  const novas = await criarLeiturasDoPedido(env, p);
  if (novas.length) p.leituras = (p.leituras || []).concat(novas);
  if (!p.repasse) { try { p.repasse = await calcularRepasse(env, p); } catch (e) { console.error('repasse', e); } }
  await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), id).run();
  // Avisa o autor: o pedido dele passa para "em andamento".
  const autores = {};
  (p.itens || []).forEach((i) => { if (i && i.autorId) autores[i.autorId] = 1; });
  for (const aid of Object.keys(autores)) {
    const r2 = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(aid).first(); if (!r2) continue;
    const u = JSON.parse(r2.dados); let mudou = false;
    (u.pedidos || []).forEach((x) => { if (x.pedidoId === id && x.status === 'novo') { x.status = 'em_andamento'; mudou = true; } });
    if (mudou) await env.DB.prepare('UPDATE contas SET dados = ?, atualizado = ? WHERE id = ?').bind(JSON.stringify(u), agora(), aid).run();
  }
  if (!p.emailEnviado) {
    const ok = await emailLivrosLiberados(env, p, p.leituras || []);
    if (ok) { p.emailEnviado = agora(); await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), id).run(); }
  }
  try { await avisarPago(env, id); } catch (e) { console.error('avisos do pago', id, e && e.stack || e); }
  return resumoPagamento(p);
}

// ---------------------------------------------------------------- Mercado Pago (Checkout Pro)
// Docs: mercadopago.com.br/developers > Checkout Pro. O aviso traz só o número do pagamento: o valor, a situação
// e o pedido são sempre lidos na API com o Access Token, então um aviso falso não libera nada.
function mpToken(env) { return String(env.MERCADOPAGO_ACCESS_TOKEN || '').trim(); }
function temMercadoPago(env) { return !!mpToken(env); }
async function mpApi(env, metodo, caminho, corpoReq) {
  const res = await fetch('https://api.mercadopago.com' + caminho, { method: metodo, signal: AbortSignal.timeout(15000), headers: { 'Authorization': 'Bearer ' + mpToken(env), 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: corpoReq ? JSON.stringify(corpoReq) : undefined });
  const d = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, d };
}
async function criarLinkMercadoPago(env, p, total) {
  const c = p.cliente || {}, nomes = String(c.nome || '').trim().split(/\s+/), volta = siteLivros(env) + '/livros.html?pedido=' + encodeURIComponent(p.id);
  // Abre a página já só com a forma escolhida na loja. O saldo em conta do Mercado Pago não pode ser retirado.
  const tirar = { pix: ['credit_card', 'debit_card', 'ticket'], cartao: ['ticket', 'bank_transfer'], boleto: ['credit_card', 'debit_card', 'bank_transfer'] }[p.forma] || [];
  const pref = {
    items: [{ id: p.id, title: 'Pedido ' + p.id + ' - Soluções Omega Livros', quantity: 1, unit_price: centavos(total), currency_id: 'BRL' }],
    payer: c.email ? { name: texto(nomes[0], 60), surname: texto(nomes.slice(1).join(' '), 100), email: texto(c.email, 160) } : undefined,
    external_reference: p.id, back_urls: { success: volta, pending: volta, failure: volta }, auto_return: 'approved',
    notification_url: siteLivros(env) + '/api/mercadopago/webhook', statement_descriptor: 'SOLUCOESOMEGA',
    payment_methods: { excluded_payment_types: tirar.map((id) => ({ id })), installments: (await pagamentoSalvo(env)).mpParcelas }
  };
  let r = await mpApi(env, 'POST', '/checkout/preferences', pref);
  // Se o Mercado Pago não aceitar o filtro, a venda não para: abre com todas as formas.
  if (r.status === 400) { console.error('Mercado Pago filtro', JSON.stringify(r.d || {}).slice(0, 300)); delete pref.payment_methods; r = await mpApi(env, 'POST', '/checkout/preferences', pref); }
  const link = r.d && r.d.init_point;
  if (!r.ok || !/^https:/.test(link || '')) {
    const bruto = JSON.stringify(r.d || {}).slice(0, 300); console.error('Mercado Pago', r.status, bruto);
    if (r.status === 401 || r.status === 403) throw new Error('O Mercado Pago recusou o Access Token (' + r.status + '). Confira se MERCADOPAGO_ACCESS_TOKEN é o de produção e se as credenciais estão ativas. Resposta: ' + bruto);
    throw new Error('O Mercado Pago recusou a cobrança (' + r.status + '): ' + bruto);
  }
  return link;
}
// Lê um pagamento na API e, se estiver aprovado, libera o pedido dele.
async function conferirMercadoPago(env, pagamentoId, pedidoId) {
  if (!temMercadoPago(env) || !/^\d{3,25}$/.test(String(pagamentoId || ''))) return null;
  const r = await mpApi(env, 'GET', '/v1/payments/' + pagamentoId);
  if (r.status === 404) return null;
  if (!r.ok || !r.d) throw new Error('Mercado Pago respondeu ' + r.status);
  return aplicarMercadoPago(env, r.d, pedidoId);
}
async function aplicarMercadoPago(env, x, pedidoId) {
  const id = String(x.external_reference || '');
  if (!/^OM[\w]{5,20}$/.test(id) || (pedidoId && id !== pedidoId) || (x.currency_id && x.currency_id !== 'BRL')) return null;
  if (x.status === 'refunded' || x.status === 'charged_back') {
    const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(), p = row && JSON.parse(row.dados);
    if (p && p.pagamentoOnline && p.pagamentoOnline.transacao === String(x.id) && p.pagamentoOnline.devolvido !== x.status) { p.pagamentoOnline.devolvido = x.status; await gravarPedido(env, p); }
    // Valor devolvido por inteiro e livro ainda não enviado: a compra foi desfeita, então o livro volta ao estoque.
    if (x.status === 'refunded' && p && p.status === 'pago' && p.pagamentoOnline && p.pagamentoOnline.transacao === String(x.id) && !p.pagamentosDuplicados) await cancelarPedido(env, id, 'reembolso', 'Valor devolvido no Mercado Pago', ['pago']);
    return null;
  }
  if (x.status !== 'approved') return null;
  const valor = Number(x.transaction_amount) || 0;
  // Taxa cobrada de verdade neste pagamento: entra no repasse no lugar da porcentagem digitada no ADM.
  const taxa = (Array.isArray(x.fee_details) ? x.fee_details : []).filter((f) => f && f.fee_payer === 'collector').reduce((a, f) => a + (Number(f.amount) || 0), 0);
  return liquidarPedido(env, id, { gateway: 'mercadopago', centavos: Math.round(valor * 100), valor, metodo: x.payment_method_id === 'pix' ? 'pix' : String(x.payment_type_id || x.payment_method_id || ''), parcelas: x.installments || 1, transacao: String(x.id), taxaReal: taxa > 0 ? centavos(taxa) : null });
}
async function webhookMercadoPago(req, env, url) {
  let b = {}; try { b = JSON.parse(await req.text() || '{}'); } catch (e) {}
  const tipo = String(b.type || url.searchParams.get('type') || url.searchParams.get('topic') || '');
  const id = String((b.data && b.data.id) || url.searchParams.get('data.id') || url.searchParams.get('id') || '');
  if (tipo !== 'payment' || !id) return json({ ok: true, ignorado: true });
  // Em caso de falha responde erro: o Mercado Pago repete o aviso mais tarde.
  try { await env.DB.prepare("INSERT INTO config (chave, dados, atualizado) VALUES ('aviso_mercadopago', '{}', ?) ON CONFLICT(chave) DO UPDATE SET atualizado = excluded.atualizado").bind(agora()).run(); await conferirMercadoPago(env, id); } catch (e) { console.error('webhook mercado pago', e && e.message || e); return json({ ok: false }, 500); }
  return json({ ok: true });
}
// Comprador voltou da página de pagamento.
async function confirmarRetorno(env, id, b) {
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first();
  if (!row) return { ok: false, erro: 'Pedido não encontrado.' };
  const p = JSON.parse(row.dados);
  if (b.slug && b.transaction_nsu) return confirmarPagamento(env, id, b.slug, b.transaction_nsu);
  if (p.status === 'aguardando_pagamento' && temMercadoPago(env) && (b.payment_id || (p.pagamentoOnline && p.pagamentoOnline.links && Object.keys(p.pagamentoOnline.links).some((k) => k.startsWith('mercadopago'))))) {
    try {
      let r = await conferirMercadoPago(env, b.payment_id, id);
      if (!r) {
        const q = await mpApi(env, 'GET', '/v1/payments/search?sort=date_created&criteria=desc&external_reference=' + encodeURIComponent(id));
        const x = q.ok && q.d && (q.d.results || []).find((y) => y.status === 'approved'); if (x) r = await conferirMercadoPago(env, x.id, id);
      }
      if (r) return r;
    } catch (e) { console.error('retorno mercado pago', e && e.message || e); }
  }
  if (p.status === 'aguardando_pagamento' && p.pagarmeId) {
    for (const orId of idsPagarme(p)) { try { const r = await conferirPagarme(env, orId, id); if (r) return r; } catch (e) { console.error('retorno pagar.me', e && e.message || e); } }
  }
  return resumoPagamento(p);
}
// Reserva para o aviso que não chegou: lê os pagamentos mexidos nos últimos 3 dias e libera os pedidos que ainda esperam.
const CRON_PAGAMENTO = '*/10 * * * *';
async function conferirPendentesMercadoPago(env) {
  const saida = { verificados: 0, mudaram: [], erros: [], vistos: null };
  if (!temMercadoPago(env)) return saida;
  const rs = await env.DB.prepare("SELECT id FROM pedidos WHERE criado > ? AND dados LIKE '%\"status\":\"aguardando_pagamento\"%' AND dados LIKE '%\"mercadopago%'").bind(new Date(Date.now() - 7 * 864e5).toISOString()).all();
  const esperando = new Set(rs.results.map((x) => x.id)); saida.verificados = esperando.size;
  // Pedido excluído que ainda pode ser pago pelo link antigo (o boleto demora mais a cair).
  const ex = await env.DB.prepare("SELECT id FROM pedidos_excluidos WHERE criado > ? AND dados LIKE '%\"mercadopago%'").bind(new Date(Date.now() - 30 * 864e5).toISOString()).all();
  ex.results.forEach((x) => esperando.add(x.id));
  if (!esperando.size) return saida;
  const q = await mpApi(env, 'GET', '/v1/payments/search?sort=date_last_updated&criteria=desc&range=date_last_updated&begin_date=NOW-3DAYS&end_date=NOW&limit=100');
  if (q.status === 401 || q.status === 403) throw new Error('O Mercado Pago recusou o Access Token (' + q.status + ').');
  if (q.ok && q.d) saida.vistos = (q.d.results || []).length;
  else saida.erros.push('A lista de pagamentos falhou (' + q.status + '): ' + JSON.stringify(q.d || {}).slice(0, 200));
  const liberar = async (x, id) => {
    esperando.delete(id);
    try { const r = await conferirMercadoPago(env, x.id, id); if (r && r.pago) saida.mudaram.push(id); else { const l = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(), y = l && JSON.parse(l.dados); saida.erros.push(id + ': pagamento encontrado, mas o pedido não foi liberado. ' + ((y && y.pagamentoErro) || '')); } }
    catch (e) { saida.erros.push(id + ': ' + String(e && e.message || e)); }
  };
  for (const x of ((q.ok && q.d && q.d.results) || [])) {
    const id = String(x.external_reference || '');
    if (x.status === 'approved' && esperando.has(id)) await liberar(x, id);
  }
  // O que não veio na lista é procurado pelo número do pedido, um por um.
  for (const id of rs.results.map((x) => x.id).filter((x) => esperando.has(x)).slice(-10)) {
    const s = await mpApi(env, 'GET', '/v1/payments/search?sort=date_created&criteria=desc&external_reference=' + encodeURIComponent(id));
    if (!s.ok || !s.d) { saida.erros.push(id + ': a busca falhou (' + s.status + ').'); continue; }
    const l = (s.d.results || []).filter((x) => String(x.external_reference || '') === id), x = l.find((y) => y.status === 'approved');
    if (x) await liberar(x, id);
    else (saida.situacao = saida.situacao || []).push(id + ': ' + (l.length ? ({ pending: 'pagamento ainda pendente', in_process: 'pagamento em análise', rejected: 'pagamento recusado', cancelled: 'pagamento cancelado ou vencido', refunded: 'valor devolvido' }[l[0].status] || l[0].status) : 'nenhum pagamento encontrado nesta conta'));
  }
  return saida;
}
// Botão do ADM: confere agora e diz quando chegou o último aviso do Mercado Pago.
async function conferirPagamentosAgora(env) {
  if (!temMercadoPago(env)) return json({ ok: false, erro: 'MERCADOPAGO_ACCESS_TOKEN não está definido neste Worker.' });
  const a = await env.DB.prepare("SELECT atualizado FROM config WHERE chave = 'aviso_mercadopago'").first();
  try { return json(Object.assign({ ok: true, ultimoAviso: a ? a.atualizado : '' }, await conferirPendentesMercadoPago(env))); }
  catch (e) { return json({ ok: false, erro: String(e && e.message || e) }); }
}
async function mercadoPagoTeste(env) {
  if (!temMercadoPago(env)) return json({ ok: false, erro: 'MERCADOPAGO_ACCESS_TOKEN não está definido neste Worker. Crie o Secret em Settings > Variables and Secrets e faça um novo deploy.' });
  try { return json({ ok: true, teste: /^TEST-/.test(mpToken(env)), link: await criarLinkMercadoPago(env, { id: 'TESTE' + String(Date.now()).slice(-6), cliente: {} }, 1) }); }
  catch (e) { return json({ ok: false, erro: String(e && e.message || e) }); }
}
// ---------------------------------------------------------------- pedido pago: Correios e e-mails
// Roda uma vez por pedido, assim que o pagamento é confirmado: cria a pré-postagem de cada envio pelos Correios e
// avisa comprador, autores e plataforma. O que falhar fica anotado no pedido, e o botão do ADM tenta só o que faltou.
const EMAIL_PLATAFORMA = 'contato@solucoesomega.com.br';
// ADM > Logística Correios: de onde os livros saem (centro de distribuição) e quem da equipe recebe os avisos de venda.
async function enviosSalvo(env) {
  const row = await env.DB.prepare("SELECT dados FROM config WHERE chave = 'envios'").first(); let d = {}; try { d = JSON.parse(row.dados) || {}; } catch (e) {}
  const centro = Object.assign({ ligado: false, nome: '', doc: '', cep: '', rua: '', num: '', bairro: '', cidade: '', uf: '' }, d.centro); centro.log = Object.assign({}, LOG_PADRAO, centro.log);
  return { centro, avisos: Array.isArray(d.avisos) && d.avisos.length ? d.avisos : [EMAIL_PLATAFORMA] };
}
async function centroEnvio(env) { const c = (await enviosSalvo(env)).centro; return c.ligado ? c : null; }
// "livros" traz os ids marcados no ADM. Sem a lista (cadastro salvo antes desta opção), vale para todos.
function noCentro(centro, livroId) { return !!centro && (!Array.isArray(centro.livros) || centro.livros.includes(String(livroId))); }
async function salvarEnvios(req, env) {
  const b = (await corpo(req)).dados || {}, x = b.centro || {}, t = (v, n) => texto(v, n).trim();
  const centro = { ligado: x.ligado === true, nome: t(x.nome, 50), doc: soNum(x.doc).slice(0, 14), cep: soNum(x.cep).slice(0, 8), rua: t(x.rua, 50), num: t(x.num, 6), bairro: t(x.bairro, 30), cidade: t(x.cidade, 30), uf: t(x.uf, 2).toUpperCase(), livros: [...new Set((Array.isArray(x.livros) ? x.livros : []).map((l) => t(l, 80)).filter(Boolean))].slice(0, 5000) };
  const g = x.log || (await enviosSalvo(env)).centro.log, sku = {};
  Object.keys(g.sku && typeof g.sku === 'object' ? g.sku : {}).slice(0, 5000).forEach((l) => { const c = codigosDeposito(t(g.sku[l], 200)).join(' + '); if (c) sku[t(l, 80)] = c; });
  centro.log = { ligado: g.ligado === true, armazem: soNum(g.armazem).slice(0, 12) || LOG_PADRAO.armazem, sedex: soNum(g.sedex).slice(0, 15) || LOG_PADRAO.sedex, pac: soNum(g.pac).slice(0, 15) || LOG_PADRAO.pac, host: g.host === 1 ? 1 : 0, sku };
  if (centro.log.ligado) {
    const sem = centro.livros.filter((l) => !sku[l]).length;
    if (!centro.ligado) throw new Falha('Para mandar pedidos ao depósito, ligue também o centro de distribuição.');
    if (sem) throw new Falha('Falta o código no depósito (SKU) de ' + sem + (sem > 1 ? ' livros marcados' : ' livro marcado') + ' no centro de distribuição.');
  }
  if (centro.ligado) {
    const falta = []; if (!centro.nome) falta.push('nome'); if (![11, 14].includes(centro.doc.length)) falta.push('CNPJ ou CPF completo'); if (centro.cep.length !== 8) falta.push('CEP com 8 números');
    if (!centro.rua) falta.push('rua'); if (!centro.num) falta.push('número (ou S/N)'); if (!centro.bairro) falta.push('bairro'); if (!centro.cidade) falta.push('cidade'); if (!UFS.includes(centro.uf)) falta.push('UF');
    if (falta.length) throw new Falha('Complete o centro de distribuição: ' + falta.join(', ') + '.');
  }
  const avisos = [...new Set((Array.isArray(b.avisos) ? b.avisos : []).map((e) => t(e, 120).toLowerCase()).filter(Boolean))];
  const ruim = avisos.find((e) => !/^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(e)); if (ruim) throw new Falha('E-mail inválido: ' + ruim);
  if (!avisos.length) throw new Falha('Informe pelo menos um e-mail para os avisos de venda.');
  if (avisos.length > 5) throw new Falha('Use no máximo 5 e-mails.');
  await gravarConfigObj(env, 'envios', { centro, avisos }); return json({ dados: { centro, avisos } });
}
// O envio sai do centro quando já nasceu assim na compra ou quando todos os livros dele estão marcados agora.
function doCentro(centro, p, e) {
  if (!centro) return null;
  const livros = e ? e.livros || [] : (p.itens || []).filter(ehFisico).map((i) => i.livroId);
  return (e && e.centro) || (livros.length && livros.every((l) => noCentro(centro, l))) ? centro : null;
}
function mesmoPacote(centro, p, e) { const g = e.k.split('~')[0]; return (p.envios || []).filter((x) => x.k.split('~')[0] === g && (x.rastreio || '') === (e.rastreio || '') && doCentro(centro, p, x)); }
// Um e-mail para cada contato. "enviados" guarda quem já recebeu, para uma nova tentativa não repetir.
async function avisarEquipe(env, assunto, html, enviados) {
  const para = (await enviosSalvo(env)).avisos, ok = enviados || {};
  for (const e of para) if (!ok[e]) ok[e] = await enviarEmail(env, e, assunto, html);
  return para.every((e) => ok[e]);
}
async function testarAvisosEquipe(env) {
  const ok = {}; await avisarEquipe(env, 'Teste: avisos de venda da loja', emailPadrao(env, 'Teste dos avisos de venda', '<p>Este contato está cadastrado para receber os avisos de pedido pago da loja.</p>'), ok);
  return json({ enviados: Object.keys(ok).filter((e) => ok[e]), falharam: Object.keys(ok).filter((e) => !ok[e]) });
}
async function mudarPedido(env, id, muda) {
  for (let t = 0; t < 5; t++) {
    const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(); if (!row) return null;
    const p = JSON.parse(row.dados); if (muda(p) === false) return null;
    const g = await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ? AND dados = ?').bind(JSON.stringify(p), id, row.dados).run();
    if (!g.meta || g.meta.changes !== 0) return p;
  }
  throw new Falha('O pedido está sendo alterado por outra tela. Tente de novo.', 409);
}
async function avisarPago(env, id, deNovo) {
  let p = await mudarPedido(env, id, (x) => {
    if (deNovo ? !['pago', 'enviado'].includes(x.status) : (x.status !== 'pago' || x.avisosPago)) return false;
    x.avisosPago = Object.assign({ autores: {} }, x.avisosPago, { em: agora() });
  });
  if (!p) return null;
  const pre = {}, centro = await centroEnvio(env), noLog = (e) => !!centro && centro.log.ligado && e.modo !== 'retirada' && !!doCentro(centro, p, e);
  // Livro guardado com os Correios: o pedido vai para o depósito, que cria a própria etiqueta.
  for (const k of (p.envios || []).filter((e) => noLog(e) && !e.rastreio && e.status === 'pendente').map((e) => e.k)) {
    const d = p.envios.find((e) => e.k === k).deposito; if (d && (d.numero || d.incerto || d.enviando || d.vez === p.avisosPago.em)) continue;
    try { p = await mandarAoDeposito(env, id, k) || p; } catch (x) { console.error('depósito', id, x && x.message || x); p = JSON.parse((await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first()).dados); }
  }
  for (const e of (p.envios || [])) {
    if (pre[e.k] || e.modo !== 'correios' || e.rastreio || e.status !== 'pendente' || noLog(e)) continue;
    // No centro de distribuição, livros de autores diferentes seguem no mesmo pacote, com um código só.
    const levar = (r) => { for (const x of (doCentro(centro, p, e) ? mesmoPacote(centro, p, e) : [e])) pre[x.k] = r; };
    try { levar(await criarPrePostagem(env, p, e)); } catch (x) { levar({ erro: String(x && x.message || x).slice(0, 300), em: agora() }); console.error('pré-postagem', id, pre[e.k].erro); }
  }
  if (Object.keys(pre).length) {
    p = await mudarPedido(env, id, (x) => { (x.envios || []).forEach((e) => { if (!pre[e.k]) return; e.prepostagem = pre[e.k]; if (pre[e.k].codigo && !e.rastreio) e.rastreio = pre[e.k].codigo; }); }) || p;
    try { await espelharEnvios(env, p); } catch (x) { console.error('espelhar envios', x); }
  }
  const a = p.avisosPago, feito = { autores: Object.assign({}, a.autores) };
  const itens = (p.itens || []).filter(Boolean), autores = [...new Set(itens.filter((i) => i.autorId && i.tipo !== 'vale').map((i) => String(i.autorId)))];
  const novos = []; for (const aid of autores) if (!feito.autores[aid]) { feito.autores[aid] = await emailPagoAutor(env, p, aid); if (feito.autores[aid]) novos.push(aid); }
  // E-book tem e-mail próprio, com o acesso. Se ele não saiu antes, o botão do ADM tenta de novo.
  if (deNovo && !p.emailEnviado && (p.leituras || []).length && await emailLivrosLiberados(env, p, p.leituras)) p.emailEnviado = agora();
  feito.comprador = a.comprador || (p.emailEnviado && !itens.some(ehFisico) ? true : await emailPagoComprador(env, p));
  feito.equipe = Object.assign({}, a.equipe);
  feito.plataforma = a.plataforma || await emailPagoPlataforma(env, p, feito);
  p = await mudarPedido(env, id, (x) => { x.avisosPago = Object.assign({}, x.avisosPago, feito); if (p.emailEnviado) x.emailEnviado = p.emailEnviado; (x.envios || []).forEach((e) => { if (novos.includes(e.autorId) && faltaNota(x, e)) e.deposito.pediuNota = agora(); }); }) || p;
  return pedirNota(env, p);
}
// Reserva do cron: pedidos pagos nas últimas 24 horas que ainda não tiveram os avisos.
async function avisarPagosPendentes(env) {
  const rs = await env.DB.prepare("SELECT id, dados FROM pedidos WHERE criado > ? AND dados LIKE '%\"status\":\"pago\"%' AND dados NOT LIKE '%\"avisosPago\"%'").bind(new Date(Date.now() - 7 * 864e5).toISOString()).all();
  const fila = rs.results.map((x) => JSON.parse(x.dados)).filter((p) => p.status === 'pago' && p.pagoEm && Date.now() - Date.parse(p.pagoEm) < 864e5).slice(0, 5);
  for (const p of fila) { try { await avisarPago(env, p.id); } catch (e) { console.error('avisos do pedido', p.id, e && e.message || e); } }
}
function reaisTxt(v) { return 'R$ ' + (Number(v) || 0).toFixed(2).replace('.', ','); }
function valorPago(p) { const o = p.pagamentoOnline || {}; return (o.pago && Number(o.valor)) || Number(p.totalServidor) || Number(p.total) || 0; }
function listaItensEmail(l) { return '<ul style="padding-left:18px">' + l.map((i) => '<li>' + qtdItem(i) + '× <strong>' + escHtml(i.titulo || 'Item') + '</strong>' + (i.formato === 'ebook' ? ' (e-book)' : i.formato === 'audio' ? ' (audiolivro)' : '') + '</li>').join('') + '</ul>'; }
function envioEmail(e) {
  return '<p>Entrega: <strong>' + escHtml(e.nome) + '</strong>' + (e.modo === 'retirada' ? (e.local ? ', em ' + escHtml(e.local) : '') : e.prazoTexto ? ', ' + escHtml(e.prazoTexto) : e.prazo ? ', até ' + escHtml(String(e.prazo)) + ' dias úteis depois da postagem' : '') + '.</p>';
}
async function emailPagoComprador(env, p) {
  const para = (p.cliente && p.cliente.email) || p.leitorEmail; if (!para) return false;
  const nome = String((p.cliente && p.cliente.nome) || '').split(' ')[0];
  return enviarEmail(env, para, 'Pagamento confirmado: pedido ' + p.id, emailPadrao(env, 'Pagamento confirmado',
    '<p>Olá' + (nome ? ', ' + escHtml(nome) : '') + '! Recebemos o pagamento do pedido <strong>' + escHtml(p.id) + '</strong>, no valor de ' + reaisTxt(valorPago(p)) + '.</p>' + listaItensEmail((p.itens || []).filter(Boolean)) +
    (p.envios || []).map(envioEmail).join('') + ((p.envios || []).some((e) => e.modo !== 'retirada') ? '<p>Quando o livro for postado, você recebe outro e-mail com o código de rastreio.</p>' : ''),
    { texto: 'Abrir a loja', link: siteLivros(env) + '/livros.html' }));
}
async function emailPagoAutor(env, p, aid) {
  const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(aid).first(), u = row && JSON.parse(row.dados); if (!u || !u.email) return false;
  const meus = (p.itens || []).filter((i) => i && String(i.autorId) === aid && i.tipo !== 'vale'), env2 = (p.envios || []).filter((e) => e.autorId === aid), centro = await centroEnvio(env), auto = !!centro && await nfeAutomatica(env, centro);
  const envio = env2.map((e) => envioEmail(e) + (e.modo === 'retirada' ? '' : doCentro(centro, p, e) ? '<p>O livro sai do centro de distribuição da Soluções Omega. Você não precisa postar nada.</p>' + (notaDoSite(e) || (auto && esperaDeposito(centro, p, e)) ? '<p>A nota fiscal também não depende de você: o site emite e manda ao comprador e ao depósito.</p>' : faltaNota(p, e) ? dadosDaNota(centro, e) : esperaDeposito(centro, p, e) && !variosAutores(p, e, centro) ? '<p>A nota fiscal precisa de um número que os Correios dão ao pedido. Espere por ele: você recebe outro e-mail quando o pedido entrar no depósito.</p>' : '') : e.prepostagem && e.prepostagem.codigo
    ? '<p>O envio já está registrado nos Correios com o código <strong>' + escHtml(e.prepostagem.codigo) + '</strong>. No painel, informe a nota fiscal ou a DC-e, baixe a etiqueta, cole no pacote e poste em uma agência' + (e.rastreio === e.prepostagem.codigo ? ' até <strong>' + diaBr(prazoEtiqueta(e)) + '</strong>' : '') + '.</p>'
    : '<p>Prepare o pacote com a nota fiscal ou a DC-e, poste e informe o código de rastreio no painel.</p>')).join('');
  return enviarEmail(env, u.email, 'Você vendeu! Pedido ' + p.id + ' pago', emailPadrao(env, 'Você tem uma venda paga',
    '<p>Olá, ' + escHtml(String(u.nome || '').split(' ')[0]) + '! O pagamento do pedido <strong>' + escHtml(p.id) + '</strong> foi confirmado.</p>' + listaItensEmail(meus) + (envio || (meus.some(ehFisico) ? '<p>Veja no painel os dados para o envio.</p>' : '<p>É um livro digital: o leitor já recebeu o acesso e você não precisa enviar nada.</p>')),
    { texto: 'Abrir o painel', link: siteLivros(env) + '/painel-prestador.html' }));
}
async function emailPagoPlataforma(env, p, feito) {
  const c = p.cliente || {}, o = p.pagamentoOnline || {}, falhas = Object.keys(feito.autores).filter((k) => !feito.autores[k]).length, centro = await centroEnvio(env);
  const envios = (p.envios || []).map((e) => '<li>' + escHtml(e.nome) + ' · ' + escHtml(e.titulos.join(', ')) + (e.autor ? ' · ' + escHtml(e.autor) : '') + (e.deposito ? e.deposito.numero ? ' · enviado ao depósito dos Correios com o número <strong>' + escHtml(e.deposito.numero) + '</strong>. ' + (notaDoSite(e) ? 'O site emite a nota fiscal em alguns minutos e avisa se ela não sair.' : 'Falta a nota fiscal, com esse número no pedido de compra (xPed) da nota e de cada produto. ' + (variosAutores(p, e) ? 'O pacote leva livros de mais de um autor, então quem envia a nota é a equipe, no ADM, em Rastreio, etiqueta e nota.' : 'O autor envia pelo painel dele. A equipe também pode enviar no ADM, em Rastreio, etiqueta e nota.')) : ' · <strong style="color:#b42318">não chegou ao depósito: ' + escHtml(e.deposito.erro || 'sem confirmação dos Correios') + '</strong>' : e.modo !== 'correios' || !e.prepostagem ? '' : e.prepostagem.codigo ? ' · registrado nos Correios: <strong>' + escHtml(e.prepostagem.codigo) + '</strong>' + (e.rastreio === e.prepostagem.codigo ? ', para postar até ' + diaBr(prazoEtiqueta(e)) : '') : ' · <strong style="color:#b42318">não registrado nos Correios: ' + escHtml(e.prepostagem.erro) + '</strong>') +
    (!e.deposito && e.modo !== 'retirada' && e.status === 'pendente' && doCentro(centro, p, e) ? '. <strong>Se este livro está guardado no depósito dos Correios, peça a eles para despachar:</strong> o envio automático ao depósito está desligado no ADM.' : '') + '</li>').join('');
  return avisarEquipe(env, 'Pedido pago: ' + p.id + ' (' + reaisTxt(valorPago(p)) + ')', emailPadrao(env, 'Pedido pago',
    '<p>Pedido <strong>' + escHtml(p.id) + '</strong>, ' + reaisTxt(valorPago(p)) + (o.pago ? ', pago por ' + escHtml(OPERADORAS[o.gateway] || 'pagamento online') + (o.metodo ? ' (' + escHtml(o.metodo) + ')' : '') : '') + '.</p><p>Comprador: ' + escHtml(c.nome || '') + ' · ' + escHtml(c.email || p.leitorEmail || '') + '</p>' +
    listaItensEmail((p.itens || []).filter(Boolean)) + (envios ? '<p>Envios:</p><ul style="padding-left:18px">' + envios + '</ul>' : '') + (falhas ? '<p><strong style="color:#b42318">O e-mail para ' + falhas + ' autor(es) não saiu.</strong></p>' : ''),
    { texto: 'Abrir os pedidos', link: siteLivros(env) + '/admin#pedidos' }), feito.equipe);
}
// Pré-postagem (API Correios v1): registra o envio e devolve o código do objeto. A cobrança só acontece na postagem, no
// cartão de postagem do Worker. A chave da NF-e ou da DC-e entra depois, quando o vendedor salva o documento.
async function correiosEnviar(env, metodo, caminho, corpoReq) {
  for (let t = 0; t < 2; t++) {
    const token = await correiosAuth(env, t > 0);
    const res = await fetch(correiosBase(env) + caminho, { method: metodo, signal: AbortSignal.timeout(12000), headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json', ...(corpoReq ? { 'Content-Type': 'application/json' } : {}) }, body: corpoReq ? JSON.stringify(corpoReq) : undefined });
    if (res.status === 401 && t === 0) continue;
    return { ok: res.ok, status: res.status, d: await res.json().catch(() => null) };
  }
}
function foneCorreios(v) { const n = soNum(v).replace(/^55(?=\d{10,11}$)/, ''); return /^\d{2}9\d{8}$/.test(n) ? { dddCelular: n.slice(0, 2), celular: n.slice(2) } : /^\d{10}$/.test(n) ? { dddTelefone: n.slice(0, 2), telefone: n.slice(2) } : {}; }
// Os Correios já cancelaram etiquetas com pontuação tipográfica (travessão, aspas curvas) na declaração de conteúdo.
function textoCorreios(v, n) {
  return String(v == null ? '' : v).normalize('NFC').replace(/[\u2010-\u2015\u2212|]/g, '-').replace(/[\u2018\u2019\u201A\u2032]/g, "'").replace(/[\u201C-\u201E\u2033]/g, '"').replace(/\u2026/g, '...').replace(/[\u2022\u00B7]/g, '-')
    .replace(/[^\x20-\x7E\u00C0-\u00FF\u00AA\u00BA]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n).trim();
}
// ---------------------------------------------------------------- depósito dos Correios (Log+)
// Os livros do centro podem ficar guardados com os Correios. O pedido pago vai para o depósito, que separa, embala, etiqueta e
// posta; o código de rastreio volta pela consulta do pedido. Usa o mesmo usuário e a mesma chave das outras APIs dos Correios.
// Manual: https://www.correios.com.br/atendimento/developers/manuais/manual-correios-log
const LOG_PADRAO = { ligado: false, armazem: '00425009', sedex: '39888', pac: '39870', host: 0, sku: {} };
const LOG_HOSTS = ['https://apps.correios.com.br', 'https://cws.correios.com.br'];   // o segundo está no manual antigo
const LOG_SIT = { S: 'Solicitado', V: 'Validado', A: 'Aprovado', EA: 'Em atendimento', EE: 'Em expedição', E: 'Expedido', EO: 'Expedido por outra transportadora', EI: 'Entregue', X: 'Concluído', C: 'Cancelado' };
const LOG_ESPERA_NOTA = 30 * 60e3;   // o manual pede meia hora entre o pedido e a nota
// Um combo usa os códigos dos livros que o formam, separados por "+". Cada um sai do estoque na quantidade comprada.
function codigosDeposito(c) { return String(c || '').split('+').map((x) => x.trim()).filter(Boolean); }
function diaBr(d) { return String(d || '').split('-').reverse().join('/'); }
function cartaoLog(env) { return soNum(env.CORREIOS_CARTAO).padStart(10, '0'); }
async function logFetch(env, g, metodo, caminho, corpoReq, cab) {
  if (!correiosLigado(env)) throw new Falha('Correios ainda não configurado no Worker.', 503);
  const base = /^hom/i.test(String(env.CORREIOS_AMBIENTE || '')) ? 'https://apphom.correios.com.br' : LOG_HOSTS[g.host] || LOG_HOSTS[0];
  const res = await fetch(base + '/efulfillment' + caminho, {
    method: metodo, redirect: 'manual', signal: AbortSignal.timeout(12000), body: corpoReq,
    headers: Object.assign({ Authorization: 'Basic ' + btoa(String(env.CORREIOS_USUARIO).trim() + ':' + String(env.CORREIOS_SENHA_API).trim()), Accept: 'application/json', numeroCartaoPostagem: cartaoLog(env) }, cab)
  });
  // Os Correios respondem ora em JSON, ora em texto puro, ora com o corpo vazio.
  const bruto = await res.text(), t = bruto.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); let d = null; try { d = JSON.parse(bruto); } catch (e) {}
  return { ok: res.ok, status: res.status, d, t: t.slice(0, 400), mudo: !t, local: res.headers.get('Location') || '', msg: String(correiosMsg(d, '') || (typeof d === 'string' ? d : t) || 'erro ' + res.status).slice(0, 300) };
}
// Os dois manuais dos Correios escrevem os campos com maiúsculas diferentes.
function campoLog(o, nome) { const k = o && typeof o === 'object' && Object.keys(o).find((x) => x.toLowerCase() === nome); return k ? o[k] : undefined; }

async function pedidoParaDeposito(env, centro, p, e, refeitos) {
  const g = centro.log, pacote = mesmoPacote(centro, p, e), m = await montarEnvio(env, p.id, e.k, null), t = m.destinatario, lim = textoCorreios, qtd = {}, sem = [];
  (p.itens || []).filter((i) => ehFisico(i) && pacote.some((x) => String(i.autorId) === x.autorId && x.livros.includes(i.livroId))).forEach((i) => {
    const cs = codigosDeposito(g.sku[String(i.livroId)]); if (!cs.length) sem.push(i.titulo); cs.forEach((c) => { qtd[c] = (qtd[c] || 0) + qtdItem(i); });
  });
  if (sem.length) throw new Falha('Falta o código no depósito (SKU) de: ' + sem.join(', ') + '. Preencha em Logística Correios > Depósito dos Correios.', 409);
  const f = foneCorreios(t.whats), h = new Date(Date.now() - 108e5).toISOString();
  const seq = [...new Set(p.envios.map((x) => x.k.split('~')[0]))].indexOf(e.k.split('~')[0]) * 10 + refeitos;   // número próprio para cada pacote do pedido
  return {
    codigoArmazem: g.armazem, numero: soNum(p.id) + (seq ? String(seq).padStart(2, '0') : ''), dataSolicitacao: diaBr(h.slice(0, 10)) + ' ' + h.slice(11, 19),
    valordeclarado: '', cartaoPostagem: cartaoLog(env), codigoservico: /sedex/i.test(e.nome || '') ? g.sedex : g.pac,
    numeroPLP: '', numeroSerie: '1', servicosAdicionais: [], cnpjTransportadora: '34028316000103',
    destinatario: {
      nome: lim(t.nome, 60), logradouro: lim(t.rua, 72), numeroEndereco: lim(t.num, 6) || 'S/N', complemento: lim(t.comp, 60), bairro: lim(t.bairro, 72) || 'Centro', cep: t.cep, cidade: lim(t.cidade, 40), uf: String(t.uf).toUpperCase(),
      ddd: f.dddCelular || f.dddTelefone || '', telefone: f.celular || f.telefone || '', email: texto(p.cliente.email, 200).trim(), cpf: t.doc.length === 11 ? t.doc : '', cnpj: t.doc.length === 14 ? t.doc : ''
    },
    itensPedido: Object.keys(qtd).map((c) => ({ codigo: c, quantidade: String(qtd[c]) }))
  };
}
// Sem estoque, os Correios guardam o pedido sem criar e ele fica preso com o número zero. Por isso o site confere antes.
async function conferirEstoqueDeposito(env, g, itens) {
  const falta = (await Promise.all(itens.map(async (i) => {
    let q; try { q = await logFetch(env, g, 'GET', '/v1/produtos/' + encodeURIComponent(i.codigo) + '/estoque?armazem=' + g.armazem); } catch (x) { return ''; }
    if (q.status === 404) return 'código ' + i.codigo + ': ' + q.msg;
    const n = q.ok ? campoLog(q.d, 'disponivel') : null, tem = Number(n);
    return n == null || String(n).trim() === '' || isNaN(tem) || tem >= Number(i.quantidade) ? '' : 'o código ' + i.codigo + ' tem ' + tem + ' no estoque e o pedido precisa de ' + i.quantidade;
  }))).filter(Boolean);
  if (falta.length) throw new Falha('Não mandei ao depósito: ' + falta.join('; ') + '. Confira o código em Logística Correios e confirme a entrada dos livros com os Correios.', 409);
}
// Uma recusa sem explicação quase sempre é CEP que não existe na base dos Correios.
async function motivoMudo(env, t) {
  let r; try { r = await correiosGet(env, '/cep/v2/enderecos/' + t.cep); } catch (x) { return ''; }
  if ([400, 404].includes(r.status)) return ' O CEP ' + t.cep + ' não foi encontrado nos Correios. Confira o endereço com o comprador.';
  const cid = r.ok && r.d && (r.d.localidade || r.d.cidade); if (!cid) return '';
  return norm(r.d.uf) === norm(t.uf) && norm(cid) === norm(t.cidade) ? ' O CEP está certo, então o motivo é outro.' : ' O CEP ' + t.cep + ' é de ' + cid + '/' + r.d.uf + ', e o pedido diz ' + t.cidade + '/' + t.uf + '.';
}
function noDeposito(e) { return !!(e.deposito && e.deposito.numero && e.deposito.sit !== 'C'); }
// Livro guardado com os Correios cujo pedido ainda não entrou no depósito: a nota espera o número que eles vão dar.
function esperaDeposito(centro, p, e) { return !!centro && !!e && !noDeposito(e) && e.status === 'pendente' && !!(centro.log.ligado || mesmoPacote(centro, p, e).some((x) => x.livros.some((l) => centro.log.sku[String(l)]))); }
// Um pacote tem uma nota só. Com livros de mais de um autor, quem cuida dela é a equipe.
function variosAutores(p, e, centro) { return new Set((e.deposito && e.deposito.numero ? p.envios.filter((x) => x.deposito && x.deposito.numero === e.deposito.numero) : centro ? mesmoPacote(centro, p, e) : [e]).map((x) => x.autorId)).size > 1; }
function faltaNota(p, e) { return ['pago', 'enviado'].includes(p.status) && noDeposito(e) && !e.deposito.nota && !notaDoSite(e) && !variosAutores(p, e); }
function docBr(v) { const n = soNum(v); return n.length === 14 ? n.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5') : n; }
function dadosDaNota(centro, e) {
  return '<p><strong>Falta só a nota fiscal (NF-e).</strong> Ela precisa ter estes dados:</p><ul style="padding-left:18px">' + (centro && soNum(centro.doc).length === 14 ? '<li>Quem emite: <strong>' + escHtml(centro.nome) + '</strong>, CNPJ ' + docBr(centro.doc) + '</li>' : '') +
    '<li>Pedido de compra (xPed), na nota e em cada produto: <strong>' + escHtml(e.deposito.numero) + '</strong></li><li>Transportadora: Correios, CNPJ 34.028.316/0001-03</li></ul>' +
    '<p>Os dados do comprador estão no painel, em Vendas e Pedidos, no botão Nota fiscal. Quando a nota estiver pronta, envie por ali o XML e o PDF. O comprador recebe por e-mail e o depósito recebe pelo sistema.</p>';
}
// Quem envia a nota é o autor. Ele recebe o número uma vez para cada pedido que entra no depósito.
async function pedirNota(env, p) {
  const feitos = [];
  try {
    for (const e of (p && p.envios) || []) {
      if (!faltaNota(p, e) || e.deposito.pediuNota) continue;
      const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(e.autorId).first(), u = row && JSON.parse(row.dados); if (!u || !u.email) continue;
      if (await enviarEmail(env, u.email, 'Falta a nota fiscal do pedido ' + p.id, emailPadrao(env, 'Envie a nota fiscal desta venda',
        '<p>Olá, ' + escHtml(String(u.nome || '').split(' ')[0]) + '! O pedido <strong>' + escHtml(p.id) + '</strong> (' + escHtml(e.titulos.join(', ')) + ') entrou no depósito dos Correios, que separa e posta o livro. Você não precisa postar nada.</p>' + dadosDaNota(await centroEnvio(env), e),
        { texto: 'Enviar a nota', link: siteLivros(env) + '/painel-prestador.html#pedidos' }))) feitos.push(e.k);
    }
    if (feitos.length) return await mudarPedido(env, p.id, (x) => { x.envios.forEach((y) => { if (feitos.includes(y.k) && y.deposito) y.deposito.pediuNota = agora(); }); }) || p;
  } catch (x) { console.error('pedido da nota', p && p.id, x); }
  return p;
}
// "manual" é o clique no ADM. Sozinho, o site nunca repete um envio que ficou sem confirmação: poderia sair livro em dobro.
async function mandarAoDeposito(env, id, k, manual) {
  const { p, e } = await envioDoPedido(env, id, k, null), centro = await centroEnvio(env);
  if (!e || !doCentro(centro, p, e)) throw new Falha('Este envio não sai do centro de distribuição.', 409);
  if (!['pago', 'enviado'].includes(p.status) || e.status !== 'pendente') throw new Falha('Este pedido não está aguardando envio.', 409);
  if (noDeposito(e)) throw new Falha('O depósito já tem este pedido, com o número ' + e.deposito.numero + '.', 409);
  const pacote = mesmoPacote(centro, p, e).map((x) => x.k), d = e.deposito || {}, antigos = (d.antigos || []).concat(d.sit === 'C' && d.numero ? d.numero : []), vez = agora();
  const grava = (novo) => mudarPedido(env, id, (x) => { (x.envios || []).forEach((y) => { if (pacote.includes(y.k)) y.deposito = Object.assign({ em: vez, antigos, trocas }, novo); }); });
  let pedido;
  // Pedido que ficou preso com o número zero não foi criado: o próximo clique usa outro número.
  const trocas = (d.trocas || 0) + (manual && d.preso ? 1 : 0);
  try { pedido = await pedidoParaDeposito(env, centro, p, e, antigos.length + trocas); if (!d.incerto && !d.enviando) await conferirEstoqueDeposito(env, centro.log, pedido.itensPedido); }
  catch (x) { await grava({ erro: String(x && x.message || x), vez: p.avisosPago && p.avisosPago.em }); throw x; }
  // Trava: dois cliques, duas telas ou a rotina automática não mandam o mesmo pedido duas vezes.
  const preso = await mudarPedido(env, id, (x) => {
    const y = (x.envios || []).find((z) => z.k === k), a = y && y.deposito;
    if (!y || y.status !== 'pendente' || noDeposito(y) || (a && a.enviando && (!manual || Date.now() - Date.parse(a.enviando) < 60000)) || (a && a.incerto && !manual)) return false;
    x.envios.forEach((z) => { if (pacote.includes(z.k)) z.deposito = { enviando: vez, antigos, trocas }; });
  });
  if (!preso) throw new Falha('Este pedido já está sendo mandado ao depósito. Atualize a tela em um minuto.', 409);
  let q = null; try { q = await logFetch(env, centro.log, 'POST', '/v1/pedidos', JSON.stringify(pedido), { 'Content-Type': 'application/json' }); } catch (x) { console.error('depósito', id, x && x.message || x); }
  // Pedido repetido: os Correios recusam pelo nosso número e dizem o deles. Zero quer dizer que ele ficou preso, sem ser criado.
  const ja = q && /j[áa]\s+cadastrado/i.test(q.t) ? (/ID do pedido:?\s*(\d+)/i.exec(q.t) || /\/pedidos\/(\d+)/.exec(q.t) || [])[1] || '' : '', travado = !!ja && !Number(ja);
  const numero = Number(ja) ? ja : q && q.ok ? (/(\d+)\/?$/.exec(q.local) || /\/pedidos\/(\d+)/.exec(q.t) || [])[1] || soNum(q.d && typeof q.d === 'object' ? campoLog(q.d, 'numeropedido') : q.d) : '';
  if (!Number(numero)) {
    const incerto = !travado && (!q || q.ok || q.status >= 500);
    const erro = travado ? 'Os Correios guardaram a tentativa anterior sem criar o pedido. Clique de novo em Mandar ao depósito: o site vai usar outro número.' : incerto ? 'Os Correios não confirmaram se receberam o pedido' + (q && !q.ok ? ' (' + q.msg + ')' : '') + '. Antes de mandar de novo, pergunte a eles pelo pedido número ' + pedido.numero + '.'
      : [401, 403].includes(q.status) ? 'Os Correios não liberaram o Log+ para o acesso deste site (' + q.msg + ').' : 'O depósito recusou o pedido: ' + (q.mudo ? 'erro ' + q.status + ', sem dizer o motivo.' + await motivoMudo(env, pedido.destinatario) : q.msg);
    await grava({ erro, incerto, preso: travado, vez: p.avisosPago && p.avisosPago.em, resposta: q ? q.status + ' ' + (q.t || '(resposta vazia)') : 'sem resposta', enviado: pedido }); throw new Falha(erro, 502);
  }
  const fila = await nfeAutomatica(env, centro) ? filaDaNota(p, numero) : null;
  const novo = await mudarPedido(env, id, (x) => {
    (x.envios || []).forEach((y) => {
      if (!pacote.includes(y.k)) return;
      y.deposito = { numero, nosso: pedido.numero, sit: 'S', em: agora(), antigos, trocas }; if (fila) y.deposito.emissao = Object.assign({}, fila);
      // O depósito cria a própria etiqueta. A que o site tinha criado não é usada e vence sozinha nos Correios.
      if (y.rastreio) { y.deposito.etiquetaSemUso = y.rastreio; y.rastreio = ''; LIMPAR_RASTREIO.forEach((c) => delete y[c]); }
      delete y.prepostagem;
    });
  });
  try { await espelharEnvios(env, novo); } catch (x) { console.error('espelhar envios', x); }
  return novo;
}
// Botão do ADM. O motivo de uma recusa fica gravado no pedido, então a tela recebe o pedido de volta também quando não deu certo.
async function pedirDeposito(req, env, id) {
  const k = String((await corpo(req)).envio || ''); let recusa = '';
  try { await pedirNota(env, await mandarAoDeposito(env, id, k, true)); } catch (x) { if (!(x instanceof Falha)) throw x; recusa = x.message; }
  const r = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first();
  return json({ ok: !recusa, recusa, pedido: r ? JSON.parse(r.dados) : null });
}
function semRastreio(e) { return noDeposito(e) && !e.rastreio && e.status === 'pendente'; }
// Consulta um pedido no depósito. Quando o código de rastreio aparece, o rastreio normal dos Correios assume.
async function verNoDeposito(env, centro, id, n) {
  let q; try { q = await logFetch(env, centro.log, 'GET', '/v1/pedidos/' + n); } catch (x) { q = { ok: false, msg: 'sem resposta' }; }
  const bom = q.ok && !!q.d, sit = bom && String(campoLog(campoLog(q.d, 'situacao'), 'codigosituacao') || '').toUpperCase(), ras = bom && [].concat(campoLog(q.d, 'rastreio') || [])[0];
  const cod = String(campoLog(ras, 'codigoobjeto') || '').toUpperCase().replace(/\s/g, '');
  const novo = await mudarPedido(env, id, (x) => { x.envios.filter((e) => semRastreio(e) && e.deposito.numero === n).forEach((e) => { e.deposito.visto = agora(); if (sit) e.deposito.sit = sit; if (cod) e.rastreio = cod; }); });
  const viva = sit === 'C' && ((novo && novo.notasSite) || []).find((z) => z.dep === n && !z.cancelada);
  if (sit === 'C') try { await avisarEquipe(env, 'O depósito cancelou o pedido ' + id, emailPadrao(env, 'Pedido cancelado pelo depósito', '<p>Os Correios cancelaram o pedido <strong>' + escHtml(id) + '</strong>, número ' + escHtml(n) + ' no depósito. O livro não vai sair.</p><p>Confirme o motivo com os Correios e mande o pedido de novo no ADM.' + (viva ? ' Antes disso, cancele ali a nota nº ' + escHtml(viva.numero) + ': ela leva o número antigo e continua valendo na Sefaz.' : '') + '</p>', { texto: 'Abrir os pedidos', link: siteLivros(env) + '/admin#pedidos' })); } catch (x) { console.error('aviso do depósito', x); }
  if (novo) try { await espelharEnvios(env, novo); await pedirNota(env, novo); } catch (x) { console.error('espelhar envios', x); }
  return { novo, erro: bom ? '' : q.msg };
}
async function atualizarDeposito(env, limite) {
  const res = { vistos: 0, erros: [] }, centro = await centroEnvio(env); if (!centro) return res;
  const rows = (await env.DB.prepare("SELECT dados FROM pedidos WHERE dados LIKE '%\"deposito\":{%'").all()).results || [], fila = [];
  rows.map((r) => JSON.parse(r.dados)).filter((p) => ['pago', 'enviado'].includes(p.status)).forEach((p) => { const vi = {}; (p.envios || []).filter(semRastreio).forEach((e) => { const n = e.deposito.numero; if (!vi[n]) { vi[n] = 1; fila.push({ id: p.id, n, visto: e.deposito.visto || '' }); } }); });
  for (const { id, n } of fila.sort((a, b) => a.visto.localeCompare(b.visto)).slice(0, limite)) {
    const q = await verNoDeposito(env, centro, id, n); res.vistos++; if (q.erro) res.erros.push(id + ': depósito: ' + q.erro);
  }
  return res;
}
// Nota fiscal do pedido que está no depósito. O manual pede o número que os Correios deram ao pedido em <compra><xPed>. Na prática, eles também conferem o xPed de cada produto.
function lerNota(xml, n) {
  if (xml.length > 1048576) throw new Falha('O XML passa de 1 MB.', 413);
  const tag = (nome, onde) => ((new RegExp('<' + nome + '>([^<]*)</' + nome + '>').exec(onde == null ? xml : onde) || [])[1] || '').trim(), parte = (nome) => (new RegExp('<' + nome + '\\b[\\s\\S]*?</' + nome + '>').exec(xml) || [''])[0];
  const chave = (/<infNFe\b[^>]*\bId\s*=\s*["']NFe(\d{44})["']/.exec(xml) || [])[1] || '', peds = [...xml.matchAll(/<xPed>([^<]*)<\/xPed>/g)].map((m) => m[1].trim()), ped = peds.find((x) => x !== n) || '', dets = xml.match(/<det\b[\s\S]*?<\/det>/g) || [], sefaz = tag('cStat', parte('protNFe'));
  if (!chave && /<(\w+:)?(comp|inf)?nfs-?e\b/i.test(xml)) throw new Falha('Esta é uma nota de serviço (NFS-e), do portal da prefeitura. A venda de livro precisa da NF-e, modelo 55, autorizada pela Sefaz.');
  if (!chaveFiscalOk(chave)) throw new Falha('Este arquivo não é o XML de uma NF-e. Baixe o arquivo XML no sistema que emitiu a nota.');
  if (chave.slice(20, 22) !== '55') throw new Falha('Esta é uma nota de consumidor (NFC-e). O depósito precisa da NF-e, modelo 55.');
  if (tag('tpAmb') === '2') throw new Falha('Esta nota foi emitida em ambiente de teste e não tem valor fiscal. Emita a nota de verdade.');
  if (!/<protNFe\b/.test(xml)) throw new Falha('Este XML ainda não tem a autorização da Sefaz. Baixe o XML da nota já autorizada.');
  if (sefaz && !['100', '150'].includes(sefaz)) throw new Falha('A Sefaz não autorizou esta nota (código ' + sefaz + '). Emita outra.');
  if (ped || !peds.includes(n)) throw new Falha('A nota precisa ter o número ' + n + ' no campo do pedido de compra (xPed). ' + (ped ? 'Nesta nota está "' + ped + '".' : 'Nesta nota ele está vazio.') + ' Corrija no sistema que emite a nota e emita outra.');
  const emit = parte('emit');
  return { chave, emit: soNum(tag('CNPJ', emit)), nome: tag('xNome', emit).replace(/&amp;/g, '&'), aviso: (!/<compra>[\s\S]*?<xPed>/.test(xml) || dets.some((x) => !/<xPed>/.test(x)) ? 'O número ' + n + ' não está em todos os lugares: ele deve ir no pedido de compra da nota e no de cada produto (xPed). Se os Correios recusarem, este pode ser o motivo. ' : '') +
    (/<transporta>[\s\S]*?34028316000103[\s\S]*?<\/transporta>/.test(xml) ? '' : 'Nesta nota os Correios não aparecem como transportadora (CNPJ 34.028.316/0001-03). Eles costumam recusar a nota sem isso.') };
}
// Um envio só: o XML vai para o depósito e o comprador recebe a nota por e-mail. Quem envia é o autor (autorId) ou a equipe (null).
async function salvarNotaDeposito(req, env, id, autorId) {
  const b = await corpo(req), k = String(b.envio || ''), xml = String(b.xml || '').replace(/^\uFEFF/, '').trim(), pdf = lerPdf(b.pdf), { p, e } = await envioDoPedido(env, id, k, autorId), n = e && noDeposito(e) && e.deposito.numero;
  if (!n) throw new Falha(autorId === null ? 'Mande o pedido ao depósito antes da nota: ela precisa levar o número que os Correios devolvem.' : 'Este pedido ainda não está no depósito dos Correios. Espere o e-mail com o número que vai na nota.', 409);
  const em = e.deposito.emissao || {}; if (autorId !== null && notaDoSite(e)) throw new Falha('O site cuida da nota fiscal deste pedido. Você não precisa enviar nada.', 409);
  if (em.anda) throw new Falha('O site está emitindo a nota deste pedido. Espere alguns minutos e atualize a tela.', 409);
  if (em.ok) throw new Falha('Este pedido já tem a nota nº ' + em.numero + ', emitida pelo site. Cancele essa nota antes de enviar outra.', 409);
  if (autorId !== null && variosAutores(p, e)) throw new Falha('Este pacote leva livros de mais de um autor. Quem envia a nota é a equipe da Soluções Omega.', 409);
  const noPacote = (y) => !!y.deposito && y.deposito.numero === n, nota = xml ? lerNota(xml, n) : { chave: (e.deposito.nota || {}).chave, aviso: '' }, chave = nota.chave;
  if (!xml && !(chave && pdf)) throw new Falha('Escolha o arquivo XML da nota.');
  const centro = await centroEnvio(env), dono = soNum(centro && centro.doc);
  if (nota.emit && dono.length === 14 && nota.emit.slice(0, 8) !== dono.slice(0, 8) && !b.confirmo) return json({ ok: false, confirmar: 'Esta nota foi emitida por ' + (nota.nome || 'outra empresa') + ', CNPJ ' + docBr(nota.emit) + '. O depósito é da ' + centro.nome + ', CNPJ ' + docBr(dono) + ', e os Correios costumam recusar nota de outro CNPJ. Enviar mesmo assim?' });
  const guarda = (chaveDoc, v) => env.DB.prepare('INSERT INTO docs_envio (id, pdf, criado) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET pdf = excluded.pdf').bind(chaveDoc, v, agora()).run();
  if (xml) await guarda(id + '|xml|' + n, xml); if (pdf) await guarda(id + '|' + k, pdf);
  const novo = await mudarPedido(env, id, (x) => {
    x.envios.filter(noPacote).forEach((y) => {
      const a = y.deposito.nota, era = y.doc || {};
      if (xml && !(a && a.ok && a.chave === chave)) y.deposito.nota = { espera: true, chave, tentativas: 0, em: agora(), por: autorId === null ? 'equipe' : 'autor' };
      y.doc = { tipo: 'nfe', chave, pdf: (era.chave === chave && !!era.pdf) || (!!pdf && y.k === k), avisado: era.avisado || y.docAntes, em: agora() };
      if (xml && y.deposito.emissao) y.deposito.emissao = { fora: agora() };
    });
  });
  const comprador = await notaAoComprador(env, novo, k);
  if (novo.envios.some((y) => noPacote(y) && y.deposito.nota.espera) && Date.now() - Date.parse(e.deposito.em) >= LOG_ESPERA_NOTA) await mandarNota(env, id, n);
  const fim = JSON.parse((await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first()).dados);
  try { await espelharEnvios(env, fim); } catch (x) { console.error('espelhar envios', x); }
  return json({ ok: true, pedido: autorId === null ? fim : undefined, comprador, aviso: nota.aviso });
}
// O comprador recebe cada nota uma vez, e mais uma se o PDF chegar depois.
async function notaAoComprador(env, p, k) {
  const e = p.envios.find((x) => x.k === k), com = e.doc.chave + ' pdf', marca = e.doc.pdf ? com : e.doc.chave; if ([marca, com].includes(e.doc.avisado)) return 'repetido';
  if (!await emailDocComprador(env, p, e, e.doc)) return 'falhou';
  await mudarPedido(env, p.id, (x) => { x.envios.forEach((y) => { if (y.doc && y.doc.chave === e.doc.chave) y.doc.avisado = marca; }); });
  return 'enviado';
}
// O manual pede o XML em formulário, sem dizer o nome do campo. O validador dos Correios, que não grava nada, mostra qual formato ele lê.
async function xmlAoDeposito(env, g, xml) {
  const cab = { 'Content-Type': 'application/x-www-form-urlencoded', codigoArmazem: g.armazem }, jeitos = ['xml=' + encodeURIComponent(xml), xml]; let ruim = null, usar = null;
  for (const c of jeitos) { const r = await logFetch(env, g, 'POST', '/v1/xmldanfepedido/verifica/schema/xml', c, cab); if (r.ok) { usar = c; break; } if (!ruim || (r.d && !ruim.d)) ruim = r; }
  if (usar === null && ruim.status < 500 && ![404, 405].includes(ruim.status)) return ruim;
  return logFetch(env, g, 'POST', '/v1/xmldanfepedido/xml', usar === null ? jeitos[0] : usar, cab);
}
async function mandarNota(env, id, n) {
  const centro = await centroEnvio(env), row = await env.DB.prepare('SELECT pdf FROM docs_envio WHERE id = ?').bind(id + '|xml|' + n).first(); if (!centro || !row) return null;
  let q; try { q = await xmlAoDeposito(env, centro.log, row.pdf); } catch (x) { q = { ok: false, status: 503, msg: 'sem resposta dos Correios' }; }
  let parou = false;
  const novo = await mudarPedido(env, id, (x) => {
    x.envios.filter((y) => y.deposito && y.deposito.numero === n && y.deposito.nota && y.deposito.nota.espera).forEach((y) => {
      const a = y.deposito.nota, vezes = a.tentativas + 1;
      if (q.ok) { y.deposito.nota = { ok: agora(), chave: a.chave }; return; }
      // Estes motivos passam sozinhos, enquanto o depósito prepara o pedido. O manual pede até 7 tentativas; os outros precisam de conserto na nota.
      parou = vezes >= 7 || !(q.status >= 500 || /pedido n[ãa]o (localizado|convertido)|pasta inexistente|falha/i.test(q.msg));
      y.deposito.nota = Object.assign(parou ? { parou: true } : { espera: true }, { chave: a.chave, tentativas: vezes, erro: q.msg, em: a.em, por: a.por });
    });
  });
  if (parou) try {
    const assunto = 'O depósito não aceitou a nota do pedido ' + id, dele = novo.envios.find((y) => y.deposito && y.deposito.numero === n && y.deposito.nota && y.deposito.nota.por === 'autor'), corpoMsg = (fim) => '<p>Pedido <strong>' + escHtml(id) + '</strong>, número ' + escHtml(n) + ' no depósito dos Correios.</p><p>Motivo: ' + escHtml(q.msg) + '</p><p>' + fim + '</p>';
    // Se foi o autor que enviou, é ele quem corrige. A equipe acompanha.
    const row = dele && await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(dele.autorId).first(), u = row && JSON.parse(row.dados);
    const foi = !!(u && u.email) && await enviarEmail(env, u.email, assunto, emailPadrao(env, 'Nota não aceita pelo depósito', corpoMsg('Corrija a nota com quem emite e envie o XML de novo no painel, em Vendas e Pedidos.'), { texto: 'Enviar a nota', link: siteLivros(env) + '/painel-prestador.html#pedidos' }));
    await avisarEquipe(env, assunto, emailPadrao(env, 'Nota não aceita pelo depósito', corpoMsg(foi ? 'O autor recebeu este mesmo aviso e pode enviar a nota corrigida pelo painel dele.' : novo.envios.some((y) => y.deposito && y.deposito.numero === n && y.deposito.nota && y.deposito.nota.por === 'site') ? 'A nota foi emitida pelo site. Se o motivo for dos Correios, resolva com eles e clique em "Mandar a nota de novo" no pedido. Se for da nota, cancele no pedido, corrija em Nota fiscal automática e emita outra.' : 'Corrija a nota e envie o XML de novo no ADM.'), { texto: 'Abrir os pedidos', link: siteLivros(env) + '/admin#pedidos' }));
  } catch (x) { console.error('aviso da nota', x); }
  if (novo) try { await espelharEnvios(env, novo); } catch (x) { console.error('espelhar envios', x); }
  return novo;
}
async function enviarNotasPendentes(env) {
  const rows = (await env.DB.prepare("SELECT dados FROM pedidos WHERE dados LIKE '%\"nota\":{\"espera\":true%'").all()).results || []; let n = 0;
  for (const p of rows.map((r) => JSON.parse(r.dados))) {
    if (!['pago', 'enviado'].includes(p.status)) continue;
    for (const x of new Set(p.envios.filter((e) => noDeposito(e) && e.deposito.nota && e.deposito.nota.espera && Date.now() - Date.parse(e.deposito.em) >= LOG_ESPERA_NOTA).map((e) => e.deposito.numero))) { if (n++ < 5) await mandarNota(env, p.id, x); }
  }
}
// ---------------------------------------------------------------- nota fiscal automática (NF-e)
// O pedido que entra no depósito ganha a nota sem ninguém digitar: o site monta a nota e pede a autorização da Sefaz pela
// Focus NFe, que assina com o certificado A1 da empresa. O certificado e a senha ficam só no site da Focus. Aqui entram dois
// secrets: FOCUS_NFE_TOKEN (notas de verdade) e FOCUS_NFE_TOKEN_TESTE (ambiente de teste, sem valor fiscal).
// Documentação: https://doc.focusnfe.com.br
const NFE_PADRAO = { ligado: false, natureza: 'Venda de mercadoria', ncm: '49019900', origem: '0', icms: '102', cfopDentro: '', cfopFora: '', pis: '', cofins: '', ibs: '', classIbs: '', frete: true, retirada: true, retCnpj: '34028316911483', retIe: '9097892730', intermed: '', intermedId: '', obs: '', extraNota: '', extraItem: '' };
// Só entram códigos que não pedem conta de imposto: os outros precisam de campos que o site não tem.
const NFE_ICMS = ['102', '103', '300', '400', '40', '41'], NFE_PIS = ['04', '05', '06', '07', '08', '09', '49', '99'];
const FOCUS_REAL = 'https://api.focusnfe.com.br', FOCUS_TESTE = 'https://homologacao.focusnfe.com.br', FOCUS_ESPERAS = [2500, 4000, 6000];
const NFE_DESISTE = 6 * 36e5;   // sem resposta por 6 horas, a equipe é avisada
const CORREIOS_CNPJ = '34028316000103', CORREIOS_NOME = 'EMPRESA BRASILEIRA DE CORREIOS E TELEGRAFOS', NFE_NOME_TESTE = 'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL';
async function nfeSalvo(env) {
  const row = await env.DB.prepare("SELECT dados FROM config WHERE chave = 'nfe'").first(); let d = {}; try { d = JSON.parse(row.dados) || {}; } catch (e) {}
  return Object.assign({}, NFE_PADRAO, d);
}
function focusToken(env, teste) { return String(env[teste ? 'FOCUS_NFE_TOKEN_TESTE' : 'FOCUS_NFE_TOKEN'] || '').trim(); }
// O que falta para emitir, já em frases para a tela.
function nfeFalta(env, g, centro, teste) {
  const f = [];
  if (!focusToken(env, teste)) f.push(teste ? 'o token de teste da Focus NFe no Cloudflare, com o nome FOCUS_NFE_TOKEN_TESTE' : 'o token de produção da Focus NFe no Cloudflare, com o nome FOCUS_NFE_TOKEN');
  if (!centro) f.push('ligar o centro de distribuição'); else if (soNum(centro.doc).length !== 14) f.push('o CNPJ de quem emite, em Centro de distribuição');
  if (!g.natureza) f.push('a natureza da operação'); if (!g.ncm) f.push('o NCM');
  if (!g.cfopDentro) f.push('o CFOP da venda dentro do estado'); if (!g.cfopFora) f.push('o CFOP da venda para outros estados');
  if (!g.pis) f.push('o código do PIS'); if (!g.cofins) f.push('o código da COFINS');
  return f;
}
// Vale como ligada só com tudo preenchido: se o token sair do Cloudflare, a nota volta a ser pedida ao autor.
async function nfeAutomatica(env, centro) { const g = await nfeSalvo(env); return g.ligado && !nfeFalta(env, g, centro).length; }
// Um teste aprovado vale enquanto os códigos forem os mesmos.
function marcaNfe(g) { return JSON.stringify(Object.keys(NFE_PADRAO).filter((k) => k !== 'ligado').map((k) => g[k])); }
async function nfeParaTela(env) {
  const g = await nfeSalvo(env), centro = await centroEnvio(env), t = g.teste || {}, dados = {}; Object.keys(NFE_PADRAO).forEach((k) => { dados[k] = g[k]; });
  return { dados, falta: nfeFalta(env, g, centro), faltaTeste: nfeFalta(env, g, centro, true), testado: t.marca === marcaNfe(g) ? t.em : '', emissor: centro ? { nome: centro.nome, doc: centro.doc, cidade: centro.cidade, uf: centro.uf } : null };
}
// "campo=valor", um por linha, com os nomes da Focus. Saída para um pedido do contador que a tela não prevê.
const NFE_FIXOS = /^(pedido_compra|numero_item|cnpj_emitente|cnpj_transportador|itens|items|formas_pagamento|(nome|cpf|cnpj|email)_destinatario)$/;
function camposExtras(v) {
  const o = {};
  String(v || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 20).forEach((l) => {
    const m = /^([a-z][a-z0-9_]{1,79})\s*=\s*(.{1,500})$/.exec(l); if (!m) throw new Falha('Nos campos extras, escreva um por linha, como campo=valor. Linha com problema: ' + texto(l, 80));
    if (NFE_FIXOS.test(m[1])) throw new Falha('O campo ' + m[1] + ' é preenchido pelo site e não pode mudar nos campos extras.'); o[m[1]] = m[2].trim();
  });
  return o;
}
async function salvarNfe(req, env) {
  const b = (await corpo(req)).dados || {}, t = (v, n) => texto(v, n).trim(), antes = await nfeSalvo(env), centro = await centroEnvio(env), ruim = [];
  const g = { ligado: b.ligado === true, natureza: t(b.natureza, 60), ncm: soNum(b.ncm).slice(0, 8), origem: t(b.origem, 1), icms: t(b.icms, 3), cfopDentro: soNum(b.cfopDentro).slice(0, 4), cfopFora: soNum(b.cfopFora).slice(0, 4), pis: t(b.pis, 2), cofins: t(b.cofins, 2), ibs: soNum(b.ibs).slice(0, 3), classIbs: soNum(b.classIbs).slice(0, 6),
    frete: b.frete !== false, retirada: b.retirada !== false, retCnpj: soNum(b.retCnpj).slice(0, 14), retIe: t(b.retIe, 14).replace(/[^0-9A-Za-z]/g, ''), intermed: soNum(b.intermed).slice(0, 14), intermedId: t(b.intermedId, 60), obs: t(b.obs, 2000).replace(/\s+/g, ' '), extraNota: t(b.extraNota, 4000), extraItem: t(b.extraItem, 4000) };
  if (g.ncm && g.ncm.length !== 8) ruim.push('o NCM tem 8 números'); if (!/^[0-8]$/.test(g.origem)) ruim.push('a origem é um número de 0 a 8'); if (!NFE_ICMS.includes(g.icms)) ruim.push('escolha o código do ICMS na lista');
  if (g.cfopDentro && !/^5\d{3}$/.test(g.cfopDentro)) ruim.push('o CFOP dentro do estado tem 4 números e começa com 5'); if (g.cfopFora && !/^6\d{3}$/.test(g.cfopFora)) ruim.push('o CFOP para outros estados tem 4 números e começa com 6');
  if (g.pis && !NFE_PIS.includes(g.pis)) ruim.push('escolha o código do PIS na lista'); if (g.cofins && !NFE_PIS.includes(g.cofins)) ruim.push('escolha o código da COFINS na lista');
  if ((g.ibs || g.classIbs) && !(g.ibs.length === 3 && g.classIbs.length === 6)) ruim.push('IBS e CBS precisam dos dois códigos, um com 3 e outro com 6 números');
  if (g.retirada && g.retCnpj.length !== 14) ruim.push('o CNPJ do depósito tem 14 números'); if ((g.intermed || g.intermedId) && !(g.intermed.length === 14 && g.intermedId.length > 1)) ruim.push('o intermediador precisa do CNPJ e do cadastro');
  if (ruim.length) throw new Falha('Confira a nota fiscal automática: ' + ruim.join('; ') + '.');
  camposExtras(g.extraNota); camposExtras(g.extraItem);
  if (g.ligado) { const f = nfeFalta(env, g, centro); if (f.length) throw new Falha('Para ligar a emissão automática, falta: ' + f.join('; ') + '.'); }
  if (antes.teste) g.teste = antes.teste;
  await gravarConfigObj(env, 'nfe', g); return json(await nfeParaTela(env));
}
async function focusFetch(env, teste, metodo, caminho, corpoReq) {
  try {
    const res = await fetch((teste ? FOCUS_TESTE : FOCUS_REAL) + '/v2' + caminho, { method: metodo, redirect: 'manual', signal: AbortSignal.timeout(20000), headers: Object.assign({ Authorization: 'Basic ' + btoa(focusToken(env, teste) + ':'), Accept: 'application/json' }, corpoReq ? { 'Content-Type': 'application/json' } : {}), body: corpoReq ? JSON.stringify(corpoReq) : undefined });
    const bruto = await res.text(); let d = null; try { d = JSON.parse(bruto); } catch (e) {}
    return { status: res.status, d: d && typeof d === 'object' ? d : {} };
  } catch (e) { return { status: 0, d: {} }; }
}
// Traduz a resposta da Focus. ok: autorizada. anda: a Sefaz está analisando. ver: já existe, falta consultar. depois: falha que passa
// sozinha. sumiu: a Focus não tem esta nota. cancelada. nao: precisa de conserto. "recusada" diz que a Sefaz respondeu não.
function lerFocus(q) {
  const d = q.d, st = String(d.status || ''), cod = String(d.codigo || ''), sefaz = String(d.status_sefaz || ''), recusada = st === 'erro_autorizacao';
  const campos = (Array.isArray(d.erros) ? d.erros : []).map((e) => [e && e.campo, e && e.mensagem].filter(Boolean).join(': ')).filter(Boolean).slice(0, 5).join('; ');
  const msg = texto([d.mensagem_sefaz ? (sefaz ? 'Sefaz ' + sefaz + ': ' : 'Sefaz: ') + d.mensagem_sefaz : d.mensagem, campos].filter(Boolean).map((x) => String(x).trim().replace(/[.\s]+$/, '')).join('. ') || (q.status ? 'erro ' + q.status : 'sem resposta'), 500);
  if (st === 'autorizado') return { r: 'ok', d };
  if (st === 'cancelado') return { r: 'cancelada', d, msg: 'Esta nota foi cancelada no painel da Focus NFe' };
  if (st === 'processando_autorizacao' || cod === 'pending_operation') return { r: 'anda' };
  if (cod === 'already_processed') return { r: 'ver' };
  if (st === 'erro_cancelamento') return { r: 'nao', msg };
  if (recusada && ['108', '109', '999'].includes(sefaz)) return { r: 'depois', recusada, msg };   // Sefaz fora do ar
  if (recusada) return { r: 'nao', recusada, msg: msg + (['204', '539'].includes(sefaz) ? '. Este número de nota já foi usado. No painel da Focus NFe, na empresa, mude a série para 2 ou aumente o próximo número' : '') };
  if (q.status === 404) return { r: 'sumiu', msg: 'a Focus NFe não encontrou esta nota' };
  if (q.status === 401) return { r: 'nao', msg: 'a Focus NFe não aceitou o token. Confira o que está no Cloudflare' };
  if (!q.status || q.status >= 500 || q.status === 429) return { r: 'depois', msg: 'a Focus NFe não respondeu (' + msg + ')' };
  return q.status < 300 ? { r: 'anda' } : { r: 'nao', msg };
}
// Os arquivos ficam na própria Focus, às vezes com desvio para outro endereço. O token só vai para a Focus.
async function baixarFocus(env, teste, caminho) {
  const base = teste ? FOCUS_TESTE : FOCUS_REAL; if (!caminho) throw new Error('sem arquivo'); let url = new URL(String(caminho), base), semSenha = false;
  for (let i = 0; i < 5 && url.protocol === 'https:'; i++) {
    const r = await fetch(url.href, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: url.origin === base && !semSenha ? { Authorization: 'Basic ' + btoa(focusToken(env, teste) + ':') } : {} });
    if (r.status >= 300 && r.status < 400 && r.headers.get('Location')) { url = new URL(r.headers.get('Location'), url); continue; }
    if (r.ok) return new Uint8Array(await r.arrayBuffer());
    if ([400, 401, 403].includes(r.status) && !semSenha) { semSenha = true; continue; }
    throw new Error('erro ' + r.status);
  }
  throw new Error('endereço inesperado');
}
async function danfeBase64(env, teste, caminho) {
  const a = await baixarFocus(env, teste, caminho); let s = ''; for (let i = 0; i < a.length; i += 32768) s += String.fromCharCode.apply(null, a.subarray(i, i + 32768));
  if (!s.startsWith('%PDF-') || s.length > 1200000) throw new Error('PDF inválido'); return btoa(s);
}
function cpfOk(c) { if (!/^\d{11}$/.test(c) || /^(\d)\1+$/.test(c)) return false; const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += +c[i] * (n + 1 - i); return (s * 10) % 11 % 10; }; return dv(9) === +c[9] && dv(10) === +c[10]; }
function ean13(v) { const c = soNum(v); if (!/^\d{13}$/.test(c)) return ''; let s = 0; for (let i = 0; i < 12; i++) s += +c[i] * (i % 2 ? 3 : 1); return (10 - s % 10) % 10 === +c[12] ? c : ''; }
// Divide centavos na proporção dos pesos, sem perder nem sobrar nenhum.
function repartir(total, pesos) { const soma = pesos.reduce((a, x) => a + x, 0); let ac = 0, feito = 0; return pesos.map((x, i) => { ac += soma ? x : 1; const v = Math.round(total * ac / (soma || pesos.length)) - feito; feito += v; return v; }); }
async function livrosDoDeposito(env, centro) {
  const sku = centro.log.sku || {}, l = [];
  ((await env.DB.prepare('SELECT id, dados FROM contas').all()).results || []).forEach((r) => (JSON.parse(r.dados).livros || []).forEach((b) => { const f = b.formatos && b.formatos.fisico, codigos = codigosDeposito(sku[String(b.id)]); if (codigos.length) l.push({ id: String(b.id), autorId: String(r.id), titulo: b.titulo || '', isbn: soNum(b.isbn), preco: (f && Number(f.preco)) || Number(b.preco) || 0, codigos }); }));
  return l;
}
// As linhas da nota são as mesmas do pedido que foi ao depósito: uma por código. Um combo vira os livros que o formam, com o preço
// dividido. Tudo em centavos, para a soma fechar com o que o comprador pagou.
async function contasDaNota(env, g, centro, p, pacote) {
  const cent = (v) => Math.round((Number(v) || 0) * 100), itens = (p.itens || []).filter(Boolean), cp = p.cupom, livros = await livrosDoDeposito(env, centro), linhas = {};
  const bruto = itens.map((i) => cent(i.preco) * qtdItem(i)), noCupom = (i) => !!cp && i.tipo !== 'vale' && noAlvo(cp.alvo, i.autorId, i.livroId), desc = cp ? repartir(cent(cp.desconto), itens.map((i, x) => noCupom(i) ? bruto[x] : 0)) : itens.map(() => 0);
  const compra = bruto.reduce((a, v) => a + v, 0) + cent(p.frete && (p.frete.valorConferido != null ? p.frete.valorConferido : p.frete.valor)) - desc.reduce((a, v) => a + v, 0), vale = cent(p.vale && p.vale.valor), pago = cent(p.totalServidor != null ? p.totalServidor : p.total);
  if (Math.abs(Math.max(0, compra - vale) - pago) > 1) throw new Falha('Os preços guardados no pedido somam ' + reaisTxt(Math.max(0, compra - vale) / 100) + ', mas o total cobrado foi ' + reaisTxt(pago / 100) + '. Emita esta nota em outro sistema e envie o XML no pedido');
  itens.forEach((i, x) => {
    if (!ehFisico(i) || !pacote.some((y) => String(i.autorId) === y.autorId && y.livros.includes(i.livroId))) return;
    const l = livros.find((b) => b.id === String(i.livroId) && b.autorId === String(i.autorId)) || { titulo: i.titulo, isbn: '', codigos: [] }, cs = l.codigos.length ? l.codigos : [l.isbn || 'LIVRO' + texto(i.livroId, 50)];
    // Os livros de um combo, cada um com o título e o preço dele no catálogo.
    const partes = cs.map((c) => (cs.length > 1 && livros.find((b) => b.codigos.length === 1 && b.codigos[0] === c)) || { titulo: cs.length > 1 ? (l.titulo || i.titulo) + ' (' + c + ')' : l.titulo || i.titulo, isbn: cs.length > 1 ? '' : l.isbn, preco: 0 });
    const pesos = partes.every((b) => b.preco > 0) ? partes.map((b) => cent(b.preco)) : partes.map(() => 1), vs = repartir(bruto[x], pesos), ds = repartir(desc[x], vs);
    cs.forEach((c, n) => { const z = linhas[c] = linhas[c] || { codigo: c, titulo: partes[n].titulo, ean: ean13(c) || ean13(partes[n].isbn), qtd: 0, valor: 0, desconto: 0, frete: 0 }; z.qtd += qtdItem(i); z.valor += vs[n]; z.desconto += ds[n]; });
  });
  const l = Object.values(linhas); if (!l.length) throw new Falha('Não encontrei os livros deste pacote no pedido');
  const grupo = ((p.frete && p.frete.grupos) || []).find((y) => y.k === pacote[0].k.split('~')[0]); if (g.frete) repartir(cent(grupo && grupo.valor), l.map((z) => z.valor)).forEach((v, n) => { l[n].frete = v; });
  const total = l.reduce((a, z) => a + z.valor - z.desconto + z.frete, 0);
  return { linhas: l, total, vale: compra > 0 ? Math.min(total, Math.round(vale * total / compra)) : 0 };
}
// "n" é o número que os Correios deram ao pedido. Ele vai no pedido de compra da nota e de cada produto.
async function montarNfe(env, g, centro, p, n) {
  const c = p.cliente || {}, t = p.entrega || {}, lim = textoCorreios, doc = soNum(c.cpf), uf = String(t.uf || '').toUpperCase(), cep = soNum(t.cep), falta = [], pacote = (p.envios || []).filter((y) => y.deposito && y.deposito.numero === n), reais = (v) => (v / 100).toFixed(2);
  if (lim(c.nome, 60).length < 2) falta.push('o nome'); if (doc.length === 14 ? false : !cpfOk(doc)) falta.push(doc ? 'um CPF válido' : 'o CPF');
  if (lim(t.rua, 60).length < 2) falta.push('a rua'); if (lim(t.cidade, 60).length < 2) falta.push('a cidade'); if (!UFS.includes(uf)) falta.push('o estado'); if (cep.length !== 8) falta.push('o CEP');
  if (falta.length) throw new Falha('Falta ' + falta.join(', ') + ' do comprador neste pedido');
  const conta = await contasDaNota(env, g, centro, p, pacote), dentro = uf === String(centro.uf).toUpperCase(), fone = soNum(c.whats).replace(/^55(?=\d{10,11}$)/, ''), zero = (nome, cst) => Object.assign({ [nome + '_situacao_tributaria']: cst }, ['49', '99'].includes(cst) ? { [nome + '_base_calculo']: '0.00', [nome + '_aliquota_porcentual']: '0.00', [nome + '_valor']: '0.00' } : {});
  // Vale o meio que a operadora informou. Sem ele (pedido marcado como pago à mão), vale a forma escolhida na compra.
  const o = p.pagamentoOnline || {}, met = o.pago ? String(o.metodo || '') : '', meio = met ? { pix: '17', bank_transfer: '17', credit_card: '03', credit: '03', debit_card: '04', debit: '04', boleto: '15', ticket: '15', account_money: '18' }[met] || '99' : { pix: '17', cartao: '03', boleto: '15' }[p.forma] || '99', resto = conta.total - conta.vale, pagos = [];
  if (conta.vale) pagos.push({ forma_pagamento: '12', valor_pagamento: reais(conta.vale) });
  if (resto || !conta.vale) pagos.push(Object.assign({ forma_pagamento: resto ? meio : '90', valor_pagamento: reais(resto) }, resto && ['03', '04', '17'].includes(meio) ? { tipo_integracao: '2' } : {}, resto && meio === '99' ? { descricao_pagamento: met ? 'Pagamento online' : 'Pagamento combinado com a loja' } : {}));
  const extraItem = camposExtras(g.extraItem), h = new Date(Date.now() - 108e5).toISOString().slice(0, 19) + '-03:00';
  return Object.assign({
    natureza_operacao: g.natureza, data_emissao: h, tipo_documento: '1', local_destino: dentro ? '1' : '2', finalidade_emissao: '1', consumidor_final: '1', presenca_comprador: '2', cnpj_emitente: soNum(centro.doc),
    nome_destinatario: lim(c.nome, 60), [doc.length === 14 ? 'cnpj_destinatario' : 'cpf_destinatario']: doc, indicador_inscricao_estadual_destinatario: '9', logradouro_destinatario: lim(t.rua, 60), numero_destinatario: lim(t.num, 60) || 'S/N',
    ...(lim(t.comp, 60) ? { complemento_destinatario: lim(t.comp, 60) } : {}), bairro_destinatario: lim(t.bairro, 60).length > 1 ? lim(t.bairro, 60) : 'Centro', municipio_destinatario: lim(t.cidade, 60), uf_destinatario: uf, cep_destinatario: cep, ...(/^\d{10,11}$/.test(fone) ? { telefone_destinatario: fone } : {}),
    ...(g.retirada ? { cnpj_retirada: g.retCnpj, nome_retirada: CORREIOS_NOME, ...(g.retIe ? { inscricao_estadual_retirada: g.retIe } : {}), logradouro_retirada: lim(centro.rua, 60), numero_retirada: lim(centro.num, 60) || 'S/N', bairro_retirada: lim(centro.bairro, 60), municipio_retirada: lim(centro.cidade, 60), uf_retirada: String(centro.uf).toUpperCase(), cep_retirada: soNum(centro.cep) } : {}),
    ...(g.intermed ? { indicador_intermediario: '1', cnpj_intermediario: g.intermed, id_intermediario: g.intermedId } : { indicador_intermediario: '0' }),
    modalidade_frete: '0', cnpj_transportador: CORREIOS_CNPJ, nome_transportador: CORREIOS_NOME, pedido_compra: String(n), formas_pagamento: pagos, informacoes_adicionais_contribuinte: [g.obs, 'Pedido ' + p.id + ' da loja ' + new URL(siteLivros(env)).host + '.'].filter(Boolean).join(' '),
    items: conta.linhas.map((z, x) => Object.assign({
      numero_item: String(x + 1), codigo_produto: texto(z.codigo, 60), ...(z.ean ? { codigo_barras_comercial: z.ean, codigo_barras_tributavel: z.ean } : {}), descricao: lim(z.titulo, 120) || 'Livro', codigo_ncm: g.ncm, cfop: dentro ? g.cfopDentro : g.cfopFora, unidade_comercial: 'UN', quantidade_comercial: String(z.qtd),
      valor_unitario_comercial: (z.valor / z.qtd / 100).toFixed(z.valor % z.qtd ? 10 : 2), valor_bruto: reais(z.valor), ...(z.desconto ? { valor_desconto: reais(z.desconto) } : {}), ...(z.frete ? { valor_frete: reais(z.frete) } : {}), inclui_no_total: '1', pedido_compra: String(n), numero_item_pedido_compra: String(x + 1),
      icms_origem: g.origem, icms_situacao_tributaria: g.icms, ...zero('pis', g.pis), ...zero('cofins', g.cofins), ...(g.ibs ? { ibs_cbs_situacao_tributaria: g.ibs, ibs_cbs_classificacao_tributaria: g.classIbs } : {})
    }, extraItem))
  }, camposExtras(g.extraNota));
}
function esperar(ms) { return new Promise((z) => setTimeout(z, ms)); }
function notaDoSite(e) { const a = e.deposito && e.deposito.emissao; return !!a && !a.fora; }
// Situação da emissão em cada envio do pacote, em deposito.emissao: na fila ou na Sefaz (anda), autorizada (ok), parada (erro),
// cancelada, ou "fora", quando a equipe enviou uma nota feita em outro sistema. "anda" vem primeiro: a rotina procura por ele.
// A referência não repete na Focus nem depois de cancelar a nota, por isso a próxima ganha outro final.
function filaDaNota(p, n) { const c = (p.notasSite || []).filter((x) => x.dep === n && x.cancelada).length; return { anda: true, ref: p.id + 'N' + n + (c ? 'R' + c : ''), em: agora() }; }
async function emitirNota(env, id, n, naTela) {
  const dela = (x) => (x.envios || []).filter((y) => y.deposito && y.deposito.numero === n && y.deposito.emissao), vez = agora();
  // Trava: a rotina e o clique no ADM não pedem a mesma nota ao mesmo tempo.
  let p = await mudarPedido(env, id, (x) => {
    const l = dela(x), a = l.length && l[0].deposito.emissao; if (!a || !a.anda || (a.vez && Date.now() - Date.parse(a.vez) < 90000)) return false;
    l.forEach((y) => { Object.assign(y.deposito.emissao, { vez, vezes: (a.vezes || 0) + 1 }); });
  });
  if (!p) return null;
  const em = dela(p)[0].deposito.emissao, k = dela(p)[0].k, g = k.split('~')[0]; let r = null, pedida = !!em.pedida;
  const grava = (novo, mais) => mudarPedido(env, id, (x) => { const l = dela(x); if (!l.length || l[0].deposito.emissao.vez !== vez) return false; l.forEach((y) => { y.deposito.emissao = Object.assign({}, novo); }); if (mais) mais(x, l); });
  const anota = (x, d, resto) => { x.notasSite = (x.notasSite || []).filter((z) => z.ref !== em.ref).concat(Object.assign({ ref: em.ref, chave: soNum(d.chave_nfe).slice(-44), numero: String(d.numero || ''), serie: String(d.serie || ''), dep: n, g, em: agora() }, resto)); };
  const consulta = async () => lerFocus(await focusFetch(env, false, 'GET', '/nfe/' + em.ref));
  try {
    if (pedida) r = await consulta();
    if (!r || r.r === 'sumiu' || (em.refazer && r.recusada)) {
      const cfg = await nfeSalvo(env), centro = await centroEnvio(env), falta = nfeFalta(env, cfg, centro); if (falta.length) throw new Falha('Falta para emitir: ' + falta.join('; '));
      const velha = (p.notasSite || []).find((z) => z.g === g && !z.cancelada); if (velha) throw new Falha('A nota nº ' + velha.numero + ' deste mesmo pacote continua valendo na Sefaz. Cancele essa nota antes de emitir outra');
      const nota = await montarNfe(env, cfg, centro, p, n);
      // Fica gravado antes de pedir: se o site parar no meio, a próxima vez consulta em vez de esquecer a nota.
      if (!await grava(Object.assign({}, em, { pedida: true }))) return null; pedida = true;
      r = lerFocus(await focusFetch(env, false, 'POST', '/nfe?ref=' + em.ref, nota));
    }
    for (const ms of FOCUS_ESPERAS) { if (!['anda', 'ver'].includes(r.r)) break; await esperar(r.r === 'ver' ? 0 : ms); r = await consulta(); }
    if (r.r === 'ok') {
      let xml = '', pdf = '';
      try { xml = new TextDecoder().decode(await baixarFocus(env, false, r.d.caminho_xml_nota_fiscal)).replace(/^\uFEFF/, '').trim(); if (!/<infNFe\b/.test(xml)) xml = ''; } catch (x) { console.error('XML da nota', id, x && x.message || x); }
      if (xml) try { pdf = await danfeBase64(env, false, r.d.caminho_danfe); } catch (x) { console.error('PDF da nota', id, x && x.message || x); }
      if (xml && (pdf || em.vezes >= 4)) return await fecharNota(env, id, n, k, grava, anota, em, r.d, xml, pdf);
      r = { r: 'depois', nota: r.d, msg: 'a Sefaz autorizou a nota nº ' + (r.d.numero || '') + ', mas o arquivo dela ainda não baixou' };
    }
  } catch (x) { if (!(x instanceof Falha)) throw x; r = { r: 'nao', msg: x.message }; }
  const msg = String(r.msg || '').replace(/[.\s]+$/, ''), volta = ['anda', 'ver', 'depois', 'sumiu'].includes(r.r) && Date.now() - Date.parse(em.em) < NFE_DESISTE;
  if (volta) return grava(Object.assign({ anda: true, ref: em.ref, em: em.em, vezes: em.vezes, pedida }, em.manual ? { manual: true } : {}, r.recusada ? { refazer: true } : {}, r.r === 'depois' ? { aviso: msg } : {}));
  p = await grava({ erro: r.r === 'anda' || r.r === 'ver' ? 'A Sefaz não respondeu em 6 horas. Veja no painel da Focus NFe se a nota saiu antes de tentar de novo' : msg.charAt(0).toUpperCase() + msg.slice(1), ref: em.ref, pedida, em: agora() }, (x) => { if (r.r === 'cancelada') anota(x, r.d, { cancelada: agora() }); else if (r.nota) anota(x, r.nota); });
  if (p && !naTela) try {
    await avisarEquipe(env, 'A nota fiscal do pedido ' + id + ' não saiu', emailPadrao(env, 'Nota fiscal parada', '<p>O site não conseguiu emitir a nota do pedido <strong>' + escHtml(id) + '</strong>, número ' + escHtml(n) + ' no depósito dos Correios.</p><p>Motivo: ' + escHtml(dela(p)[0].deposito.emissao.erro) + '.</p><p>Corrija e clique em "Tentar de novo" no pedido, no ADM. Se preferir, envie ali a nota feita em outro sistema.</p>', { texto: 'Abrir os pedidos', link: siteLivros(env) + '/admin#pedidos' }));
  } catch (x) { console.error('aviso da emissão', x); }
  return p;
}
// A nota autorizada entra no pedido como a que alguém enviaria à mão: o comprador recebe por e-mail e o depósito, pelo sistema.
async function fecharNota(env, id, n, k, grava, anota, em, d, xml, pdf) {
  let aviso = '', chave = soNum(d.chave_nfe).slice(-44); try { chave = lerNota(xml, n).chave; } catch (x) { aviso = x.message; }
  const guarda = (x, v) => env.DB.prepare('INSERT INTO docs_envio (id, pdf, criado) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET pdf = excluded.pdf').bind(x, v, agora()).run();
  await guarda(id + '|xml|' + n, xml); if (pdf) await guarda(id + '|' + k, pdf);
  let p = await grava({ avisar: true, ok: agora(), ref: em.ref, chave, numero: String(d.numero || ''), serie: String(d.serie || '') }, (x, l) => {
    anota(x, Object.assign({}, d, { chave_nfe: chave }));
    l.forEach((y) => {
      const era = y.doc || {};
      y.deposito.nota = Object.assign(aviso ? { parou: true, erro: aviso } : { espera: true }, { chave, tentativas: 0, em: agora(), por: 'site' });
      y.doc = { tipo: 'nfe', chave, pdf: !!pdf && y.k === k, avisado: era.avisado || y.docAntes, em: agora() };
    });
  });
  if (!p) return null;
  if (aviso) await avisarEquipe(env, 'Confira a nota fiscal do pedido ' + id, emailPadrao(env, 'Confira a nota fiscal', '<p>A Sefaz autorizou a nota nº ' + escHtml(d.numero) + ' do pedido <strong>' + escHtml(id) + '</strong>, mas o depósito não vai aceitar.</p><p>Motivo: ' + escHtml(aviso) + '</p><p>Cancele a nota no ADM, no pedido, e fale com quem cuida do site.</p>', { texto: 'Abrir os pedidos', link: siteLivros(env) + '/admin#pedidos' }));
  // Se o pedido foi cancelado enquanto a Sefaz analisava, a nota não segue. A rotina avisa a equipe para cancelar.
  if (aviso || p.status === 'cancelado') await mudarPedido(env, id, (x) => { x.envios.forEach((y) => { if (y.deposito && y.deposito.numero === n && y.deposito.emissao) delete y.deposito.emissao.avisar; }); });
  else {
    await mandarNotaPronta(env, p, k);
    if (Date.now() - Date.parse(p.envios.find((y) => y.k === k).deposito.em) >= LOG_ESPERA_NOTA) await mandarNota(env, id, n);
  }
  p = JSON.parse((await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first()).dados);
  try { await espelharEnvios(env, p); } catch (x) { console.error('espelhar envios', x); }
  return p;
}
async function mandarNotaPronta(env, p, k) {
  let foi; try { foi = await notaAoComprador(env, p, k); } catch (x) { console.error('nota ao comprador', p.id, x); return; }
  const e = p.envios.find((y) => y.k === k), n = e.deposito.numero, sem = foi === 'falhou' && !!((p.cliente && p.cliente.email) || p.leitorEmail) && Date.now() - Date.parse(e.deposito.emissao.ok) < 864e5;
  if (!sem) await mudarPedido(env, p.id, (x) => { x.envios.forEach((y) => { if (y.deposito && y.deposito.numero === n && y.deposito.emissao) delete y.deposito.emissao.avisar; }); });
}
// A cada 10 minutos: emite as notas da fila, acompanha as que a Sefaz ainda não respondeu e repete o e-mail que não saiu.
async function cuidarNotas(env) {
  const busca = async (sql) => ((await env.DB.prepare('SELECT dados FROM pedidos WHERE ' + sql).all()).results || []).map((r) => JSON.parse(r.dados));
  const vistos = new Set(), fila = (await busca("dados LIKE '%\"emissao\":{\"anda\":true%'")).flatMap((p) => p.envios.filter((e) => notaDoSite(e) && e.deposito.emissao.anda && !vistos.has(e.deposito.emissao.ref) && vistos.add(e.deposito.emissao.ref)).map((e) => ({ p, e, em: e.deposito.emissao, n: e.deposito.numero })));
  const centro = fila.length ? await centroEnvio(env) : null, auto = !!centro && await nfeAutomatica(env, centro); let feitas = 0;
  for (const { p, e, em, n } of fila.sort((a, b) => (a.em.vezes || 0) - (b.em.vezes || 0))) {
    try {
      // Ainda não foi pedida, e o pedido caiu, o depósito cancelou ou a emissão foi desligada: sai da fila e volta para o autor.
      if (!em.pedida && (!['pago', 'enviado', 'entregue'].includes(p.status) || !noDeposito(e) || (!auto && !em.manual))) {
        const q = await mudarPedido(env, p.id, (x) => { const l = x.envios.filter((y) => y.deposito && y.deposito.numero === n && y.deposito.emissao && y.deposito.emissao.anda && !y.deposito.emissao.pedida); if (!l.length) return false; l.forEach((y) => { delete y.deposito.emissao; }); });
        if (q) { await espelharEnvios(env, q); await pedirNota(env, q); } continue;
      }
      if (feitas++ >= 3) continue;
      // O depósito pode ter recusado o pedido depois de dar o número: melhor saber antes de emitir.
      if (!em.pedida && centro && semRastreio(e)) { const q = await verNoDeposito(env, centro, p.id, n); if (q.novo && !noDeposito(q.novo.envios.find((y) => y.k === e.k))) continue; }
      const q = await emitirNota(env, p.id, n); if (q) await espelharEnvios(env, q);
    } catch (x) { console.error('emissão da nota', p.id, x && x.stack || x); }
  }
  // O comprador ainda não recebeu a nota: tenta de novo por um dia.
  for (const p of (await busca("dados LIKE '%\"emissao\":{\"avisar\":true%'")).slice(0, 5)) {
    const e = p.status !== 'cancelado' && p.envios.find((y) => y.doc && notaDoSite(y) && y.deposito.emissao.avisar), vez = agora(); if (!e) continue;
    const q = await mudarPedido(env, p.id, (x) => { const a = ((x.envios.find((y) => y.k === e.k) || {}).deposito || {}).emissao; if (!a || !a.avisar || Date.now() - Date.parse(a.tentou || a.ok) < 3e5) return false; a.tentou = vez; });
    if (q) await mandarNotaPronta(env, q, e.k);
  }
  // Pedido cancelado com a nota ainda valendo: só uma pessoa cancela nota, e o prazo é curto.
  for (const p of await busca("dados LIKE '%\"status\":\"cancelado\"%' AND dados LIKE '%\"notasSite\":[{%' AND dados NOT LIKE '%\"avisouNota\":%'")) {
    const vivas = (p.notasSite || []).filter((z) => !z.cancelada); if (p.status !== 'cancelado' || !vivas.length) continue;
    if (!await mudarPedido(env, p.id, (x) => { if (x.avisouNota || x.status !== 'cancelado') return false; x.avisouNota = agora(); })) continue;
    try { await avisarEquipe(env, 'Cancele a nota fiscal do pedido ' + p.id, emailPadrao(env, 'Nota de pedido cancelado', '<p>O pedido <strong>' + escHtml(p.id) + '</strong> foi cancelado, mas a nota nº ' + escHtml(vivas.map((z) => z.numero).join(', ')) + ' continua valendo na Sefaz.</p><p>Cancele a nota no ADM, no pedido. O prazo comum é de 24 horas depois da emissão. Se já passou, fale com o contador.</p>', { texto: 'Abrir os pedidos', link: siteLivros(env) + '/admin#pedidos' })); } catch (x) { console.error('aviso de nota viva', x); }
  }
}
// Botão do ADM: emite agora, tenta de novo ou manda outra vez ao depósito a nota que ele recusou.
async function pedirEmissao(req, env, id) {
  const b = await corpo(req), { p, e } = await envioDoPedido(env, id, String(b.envio || ''), null), d = e && e.deposito, n = d && d.numero, nota = (d && d.nota) || {}, em = (d && d.emissao) || {}, dela = (x) => x.envios.filter((y) => y.deposito && y.deposito.numero === n);
  const volta = async (extra) => json(Object.assign({ ok: true, pedido: JSON.parse((await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first()).dados) }, extra));
  if (!e || !noDeposito(e)) throw new Falha('Mande o pedido ao depósito antes: a nota precisa levar o número que os Correios devolvem.', 409);
  if (!['pago', 'enviado', 'entregue'].includes(p.status)) throw new Falha('Este pedido não está pago.', 409);
  if (em.ok) {
    if (!nota.parou) throw new Falha('Este pedido já tem a nota nº ' + em.numero + ', emitida pelo site.', 409);
    await mudarPedido(env, id, (x) => { dela(x).forEach((y) => { if (y.deposito.nota && y.deposito.nota.parou) y.deposito.nota = { espera: true, chave: em.chave, tentativas: 0, em: agora(), por: 'site' }; }); });
    await mandarNota(env, id, n); return volta();
  }
  if (!em.anda) {
    const falta = nfeFalta(env, await nfeSalvo(env), await centroEnvio(env)); if (falta.length) throw new Falha('Falta para emitir: ' + falta.join('; ') + '. Complete em Logística Correios > Nota fiscal automática.', 409);
    if (nota.chave && !nota.parou) throw new Falha('Este pedido já tem uma nota, com a chave ' + nota.chave + '.', 409);
    if (nota.chave && !b.confirmo) return json({ ok: false, confirmar: 'Este pedido já tem uma nota feita em outro sistema, que o depósito não aceitou. Se ela ainda vale na Sefaz, cancele lá antes de emitir outra. Emitir pelo site mesmo assim?' });
    if (!await mudarPedido(env, id, (x) => {
      const l = dela(x), nova = Object.assign(filaDaNota(x, n), { manual: true, refazer: true }), a = l[0].deposito.emissao || {}; if (a.anda || a.ok) return false;
      if (a.ref === nova.ref && a.pedida) nova.pedida = true; l.forEach((y) => { y.deposito.emissao = Object.assign({}, nova); });
    })) return volta();
  }
  await emitirNota(env, id, n, true); const fim = JSON.parse((await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first()).dados);
  try { await espelharEnvios(env, fim); } catch (x) { console.error('espelhar envios', x); }
  return volta();
}
async function cancelarNota(req, env, id) {
  const b = await corpo(req), motivo = textoCorreios(b.motivo, 255), row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(), p = row && JSON.parse(row.dados), z = p && (p.notasSite || []).find((x) => x.ref === String(b.ref || ''));
  if (!z) throw new Falha('Nota não encontrada neste pedido.', 404); if (z.cancelada) throw new Falha('Esta nota já está cancelada.', 409);
  if (motivo.length < 15) throw new Falha('Escreva o motivo com pelo menos 15 letras: ele vai para a Sefaz.');
  let r = lerFocus(await focusFetch(env, false, 'DELETE', '/nfe/' + z.ref, { justificativa: motivo })); const recusa = r.msg;
  if (r.r !== 'cancelada') r = lerFocus(await focusFetch(env, false, 'GET', '/nfe/' + z.ref));   // pode já estar cancelada no painel da Focus
  if (r.r !== 'cancelada') throw new Falha('A nota nº ' + z.numero + ' não foi cancelada. ' + (recusa || 'A Sefaz ainda não respondeu. Tente de novo em alguns minutos') + '.', 502);
  const novo = await mudarPedido(env, id, (x) => {
    x.notasSite.forEach((y) => { if (y.ref === z.ref) Object.assign(y, { cancelada: agora(), motivo }); });
    (x.envios || []).forEach((y) => {
      const d = y.deposito; if (d && d.emissao && d.emissao.ref === z.ref) d.emissao = { cancelada: agora(), ref: z.ref, numero: z.numero };
      if (d && d.nota && d.nota.chave === z.chave) delete d.nota;
      if (y.doc && y.doc.chave === z.chave) { if (y.doc.avisado) y.docAntes = y.doc.avisado; delete y.doc; }
    });
  });
  // A cópia da nota cancelada sai do site. A original continua guardada na Focus NFe.
  for (const y of novo.envios) if (!y.doc) await env.DB.prepare('DELETE FROM docs_envio WHERE id = ?').bind(id + '|' + y.k).run();
  await env.DB.prepare('DELETE FROM docs_envio WHERE id = ? AND instr(pdf, ?) > 0').bind(id + '|xml|' + z.dep, z.chave).run();
  try { await espelharEnvios(env, novo); } catch (x) { console.error('espelhar envios', x); }
  return json({ ok: true, pedido: novo });
}
// Duas notas no ambiente de teste da Sefaz, uma dentro do estado e outra para fora. Não têm valor fiscal nem mexem em pedidos.
async function testarNfe(env) {
  const g = await nfeSalvo(env), centro = await centroEnvio(env), falta = nfeFalta(env, g, centro, true); if (falta.length) return json({ ok: false, erro: 'Falta para testar: ' + falta.join('; ') + '.' });
  const l = (await livrosDoDeposito(env, centro)).find((x) => x.codigos.length === 1 && x.preco > 0) || { id: 'teste', autorId: 'teste', titulo: 'Livro de teste', preco: 10 }, uf = String(centro.uf).toUpperCase(), marca = Date.now().toString(36).toUpperCase(), fim = Date.now() + 20000;
  const casos = [{ onde: 'Venda dentro do estado (' + uf + ')', t: { rua: centro.rua, num: centro.num, bairro: centro.bairro, cidade: centro.cidade, uf, cep: centro.cep } },
    uf === 'SP' ? { onde: 'Venda para outro estado (PR)', t: { rua: 'Rua XV de Novembro', num: '100', bairro: 'Centro', cidade: 'Curitiba', uf: 'PR', cep: '80020310' } } : { onde: 'Venda para outro estado (SP)', t: { rua: 'Praça da Sé', num: '100', bairro: 'Sé', cidade: 'São Paulo', uf: 'SP', cep: '01001000' } }];
  const notas = await Promise.all(casos.map(async ({ onde, t }, x) => {
    const ref = 'TESTE' + marca + x, ruim = (msg) => ({ onde, ok: false, msg: String(msg || '').replace(/[.\s]+$/, '') }); let r;
    try { r = lerFocus(await focusFetch(env, true, 'POST', '/nfe?ref=' + ref, await montarNfe(env, g, centro, { id: 'TESTE', forma: 'pix', cliente: { nome: NFE_NOME_TESTE, cpf: '11144477735' }, entrega: t, itens: [{ autorId: l.autorId, livroId: l.id, titulo: l.titulo, preco: l.preco, qty: 1, formato: 'fisico' }], frete: { valor: 10, grupos: [{ k: 'teste', valor: 10 }] }, total: centavos(l.preco + 10), envios: [{ k: 'teste~1', autorId: l.autorId, livros: [l.id], deposito: { numero: '999999' } }] }, '999999'))); }
    catch (e) { if (!(e instanceof Falha)) throw e; return ruim(e.message); }
    while (['anda', 'ver'].includes(r.r) && Date.now() < fim) { await esperar(FOCUS_ESPERAS[0]); r = lerFocus(await focusFetch(env, true, 'GET', '/nfe/' + ref)); }
    if (r.r !== 'ok') return ruim(r.r === 'anda' ? 'A Sefaz de teste ainda não respondeu. Tente de novo em alguns minutos' : r.msg);
    let xml = '', pdf = ''; try { xml = new TextDecoder().decode(await baixarFocus(env, true, r.d.caminho_xml_nota_fiscal)); } catch (e) {} try { pdf = await danfeBase64(env, true, r.d.caminho_danfe); } catch (e) {}
    // O depósito só aceita a nota com o número do pedido nos dois lugares e com os Correios como transportadora.
    const semNumero = xml && !(/<compra>[\s\S]*?<xPed>999999<\/xPed>/.test(xml) && /<det\b[\s\S]*?<xPed>999999<\/xPed>[\s\S]*?<\/det>/.test(xml) && /<transporta>[\s\S]*?34028316000103/.test(xml));
    return Object.assign(semNumero ? ruim('A nota foi autorizada, mas saiu sem o número do depósito ou sem os Correios como transportadora') : { onde, ok: true, msg: '' }, { numero: String(r.d.numero || ''), pdf, conferida: !!xml });
  }));
  const ok = notas.every((x) => x.ok); if (ok) await gravarConfigObj(env, 'nfe', Object.assign({}, await nfeSalvo(env), { teste: { em: agora(), marca: marcaNfe(g) } }));
  return json({ ok, notas, tela: await nfeParaTela(env) });
}

// Botão do ADM: só consulta. Mostra se o Log+ aceita o acesso deste site e procura cada livro no estoque.
async function testarDeposito(req, env) {
  if (!correiosLigado(env)) return json({ ok: false, erro: 'Os Correios ainda não estão configurados no Cloudflare.' });
  const b = await corpo(req), cfg = await enviosSalvo(env), g = cfg.centro.log, itens = (Array.isArray(b.itens) ? b.itens : []).slice(0, 30).map((i) => ({ id: texto(i && i.id, 80), codigo: codigosDeposito(texto(i && i.codigo, 200)).join(' + ') }));
  const ver = (c) => logFetch(env, g, 'GET', '/v1/produtos/' + encodeURIComponent(c) + '/estoque?armazem=' + g.armazem), com = itens.filter((i) => i.codigo), todos = [...new Set(com.flatMap((i) => codigosDeposito(i.codigo)))].slice(0, 40);
  let q = null, era = g.host;
  for (const h of [era, 1 - era]) { g.host = h; try { q = await ver(todos[0] || 'TESTE'); } catch (e) { q = null; } if (q && (q.d || [401, 403].includes(q.status))) break; }
  if (!q || !(q.d || [401, 403].includes(q.status))) return json({ ok: false, erro: 'O Log+ não respondeu como o manual descreve (' + (q ? q.msg : 'sem resposta') + ').' });
  if ([401, 403].includes(q.status)) return json({ ok: false, erro: 'Os Correios não liberaram o Log+ para o acesso deste site (' + q.msg + '). Peça ao seu contato comercial para incluir o Log+ no contrato e na chave da API.' });
  if (!q.ok && /cart[ãa]o|armaz[ée]m/i.test(q.msg)) return json({ ok: false, erro: 'O Log+ respondeu: ' + q.msg + '. Confira o código do armazém e se o cartão de postagem tem o Log+.' });
  if (!q.ok && !/produto|estoque/i.test(q.msg)) return json({ ok: false, erro: 'O Log+ respondeu: ' + q.msg });
  if (g.host !== era) await gravarConfigObj(env, 'envios', cfg);
  const visto = {};
  // Um código inventado serve de prova: se os Correios responderem a ele como a um livro cadastrado, o teste não confirma nada.
  const falso = 'SITE-' + Date.now().toString(36).toUpperCase(), ler = (r) => { const n = r.ok ? campoLog(r.d, 'disponivel') : null; return n != null && String(n).trim() !== '' && !isNaN(Number(n)) ? { tem: Number(n) } : { msg: r.ok ? 'os Correios responderam sem dizer o estoque' : r.msg }; };
  await Promise.all(todos.concat(falso).map(async (c, n) => { let r; try { r = n || !todos.length ? await ver(c) : q; } catch (e) { r = { ok: false, msg: 'sem resposta', t: '' }; } visto[c] = Object.assign(ler(r), { bruto: r.status + ' ' + r.t }); }));
  const semProva = visto[falso].tem !== undefined, respostas = todos.concat(semProva ? falso : []).map((c) => c + ': ' + visto[c].bruto);
  const livros = com.map((i) => { const cs = codigosDeposito(i.codigo), falta = cs.find((c) => !visto[c] || visto[c].msg); return { id: i.id, codigo: i.codigo, ok: !falta, falta: falta || '', tem: falta ? 0 : Math.min(...cs.map((c) => visto[c].tem)), msg: falta ? (visto[falta] || { msg: 'não conferido' }).msg : '' }; });
  // A lista completa não está descrita no manual. Se os Correios devolverem, ajuda a achar os códigos que faltam.
  let codigos = [];
  if (livros.length < itens.length || livros.some((i) => !i.ok)) try { const l = await logFetch(env, g, 'GET', '/v1/produtos/estoque?armazem=' + g.armazem); if (l.ok && Array.isArray(l.d)) codigos = l.d.map((x) => String(campoLog(x, 'codigo') || campoLog(x, 'sku') || campoLog(x, 'produto') || '')).filter(Boolean).slice(0, 60); } catch (e) {}
  return json({ ok: true, livros, codigos, semProva, respostas });
}

// Etiqueta nova no lugar da que os Correios cancelaram. Só sai com clique no ADM e depois de conferir o cancelamento.
async function reemitirEtiqueta(req, env, id) {
  const k = String((await corpo(req)).envio || ''), { p, e } = await envioDoPedido(env, id, k, null);
  if (!e || !e.prepostagem || !e.prepostagem.codigo || e.rastreio !== e.prepostagem.codigo) throw new Falha('Este envio não tem etiqueta criada pelo site.', 409);
  if (!['pago', 'enviado'].includes(p.status) || e.status === 'entregue') throw new Falha('Este pedido não está aguardando envio.', 409);
  const velho = e.rastreio, visto = { rastreio: velho }, r = await rastrearCorreiosPedido(env, visto);
  if (r.erro) throw new Falha('Não consegui conferir a etiqueta nos Correios agora: ' + r.erro, 503);
  if (r.novo) throw new Falha('Os Correios já receberam o pacote com a etiqueta ' + velho + '. Clique em "Atualizar rastreios agora".', 409);
  if (!visto.etiquetaCancelada && !etiquetaMorta(e)) throw new Falha('A etiqueta ' + velho + ' não está cancelada nos Correios. Use a que já existe.', 409);
  const centro = await centroEnvio(env), pacote = (doCentro(centro, p, e) ? mesmoPacote(centro, p, e) : [e]).map((x) => x.k), vez = agora();
  // Trava curta: dois cliques ou duas telas não criam duas etiquetas.
  const preso = await mudarPedido(env, id, (x) => {
    const y = (x.envios || []).find((z) => z.k === k);
    if (!y || y.rastreio !== velho || (y.reemitindo && Date.now() - Date.parse(y.reemitindo) < 120000)) return false;
    y.reemitindo = vez;
  });
  if (!preso) throw new Falha('Já há uma etiqueta nova sendo criada para este envio. Atualize a tela em um minuto.', 409);
  let nova;
  try { nova = await criarPrePostagem(env, p, e); }
  catch (x) { await mudarPedido(env, id, (z) => { const y = (z.envios || []).find((w) => w.k === k); if (!y) return false; delete y.reemitindo; }); throw x; }
  const novo = await mudarPedido(env, id, (x) => {
    (x.envios || []).forEach((y) => {
      if (!pacote.includes(y.k)) return;
      LIMPAR_RASTREIO.concat('reemitindo', 'informadoEm', 'informadoPor').forEach((c) => delete y[c]);
      y.etiquetasCanceladas = (y.etiquetasCanceladas || []).concat({ codigo: velho, em: vez }).slice(-10);
      y.prepostagem = nova; y.rastreio = nova.codigo; y.status = 'pendente';
    });
    if (x.status === 'enviado' && !statusDosEnvios(x)) x.status = 'pago';
  });
  try { await espelharEnvios(env, novo); } catch (x) { console.error('espelhar envios', x); }
  return json({ ok: true, pedido: novo, codigo: nova.codigo });
}
async function criarPrePostagem(env, p, e) {
  if (!correiosLigado(env)) throw new Falha('Correios ainda não configurado no Worker.');
  if (/^n/i.test(String(env.CORREIOS_PREPOSTAGEM || ''))) throw new Falha('Pré-postagem desligada em CORREIOS_PREPOSTAGEM.');
  const g = ((p.frete && p.frete.grupos) || []).find((x) => e.k === x.k + '~' + e.autorId), servico = soNum(g && g.codigo);
  if (!servico) throw new Falha('O pedido não tem o código do serviço dos Correios.');
  const m = await montarEnvio(env, p.id, e.k, null), r = m.remetente, t = m.destinatario;
  const cepR = r.cep.length === 8 ? await correiosCep(env, r.cep) : null, ce = (cepR && cepR.endereco) || {};
  // O autor digita o endereço em um campo só: "Rua X, 123 - Bairro". Rua e bairro do CEP, quando existem, valem mais.
  const partes = /^(.*?)[,\s]+(?:n[º°o.]*\s*)?(\d{1,6}|s\/?n)\b[\s,-]*(.*)$/i.exec(r.endereco) || ['', r.endereco, '', ''];
  const cd = r.centro, rua = cd ? cd.rua : ce.rua || partes[1], num = cd ? cd.num : partes[2] || 'S/N', bairro = cd ? cd.bairro : ce.bairro || partes[3].split(/\s+-\s+|,/).pop(), falta = [];
  if (!r.nome) falta.push('nome'); if (![11, 14].includes(r.doc.length)) falta.push('CPF ou CNPJ'); if (r.cep.length !== 8) falta.push('CEP'); if (!rua) falta.push('rua'); if (!bairro) falta.push('bairro');
  if (!(r.cidade || ce.cidade)) falta.push('cidade'); if (!(r.uf || ce.uf)) falta.push('UF');
  if (falta.length) throw new Falha('Faltam dados do remetente' + (e.autor ? ' (' + e.autor + ')' : '') + ': ' + falta.join(', ') + '. Se o livro sai do centro de distribuição, marque em Logística Correios.');
  const juntos = cd ? mesmoPacote(cd, p, e) : [e];
  const itens = (p.itens || []).filter((i) => ehFisico(i) && juntos.some((x) => String(i.autorId) === x.autorId && x.livros.includes(i.livroId))), pac = (await correiosPacotes(env, itens))[0], lim = textoCorreios;
  const q = await correiosEnviar(env, 'POST', '/prepostagem/v1/prepostagens', {
    remetente: { nome: lim(r.nome, 50), cpfCnpj: r.doc, endereco: { cep: r.cep, logradouro: lim(rua, 50), numero: num.toUpperCase().replace('SN', 'S/N'), bairro: lim(bairro, 30), cidade: lim(ce.cidade || r.cidade, 30), uf: String(ce.uf || r.uf).toUpperCase() } },
    destinatario: { nome: lim(t.nome, 50), ...(t.doc ? { cpfCnpj: t.doc } : {}), ...(p.cliente.email ? { email: texto(p.cliente.email, 50).trim() } : {}), ...foneCorreios(t.whats), endereco: { cep: t.cep, logradouro: lim(t.rua, 50), numero: lim(t.num, 6) || 'S/N', ...(t.comp ? { complemento: lim(t.comp, 30) } : {}), bairro: lim(t.bairro, 30) || 'Centro', cidade: lim(t.cidade, 30), uf: String(t.uf).toUpperCase(), regiao: String(t.uf).toUpperCase() } },
    codigoServico: servico, pesoInformado: String(pac.peso), codigoFormatoObjetoInformado: '2', alturaInformada: String(pac.altura), larguraInformada: String(pac.largura), comprimentoInformado: String(pac.comprimento),
    cienteObjetoNaoProibido: '1', pedidoExternoOrigem: p.id,
    itensDeclaracaoConteudo: m.itens.map((i) => ({ conteudo: lim('Livro: ' + i.titulo, 60), quantidade: String(i.qtd), valor: Math.max(0.01, i.valor).toFixed(2) })),
    ...(m.doc && m.doc.chave ? { chaveNFe: m.doc.chave } : {})
  });
  const d = q.d || {};
  if (!q.ok || !d.id || !d.codigoObjeto || d.motivoCancelamento) throw new Falha('Os Correios não aceitaram o envio (' + q.status + '): ' + (d.motivoCancelamento || correiosMsg(d, 'sem detalhes.')));
  return { id: String(d.id), codigo: String(d.codigoObjeto), prazo: d.prazoPostagem || '', em: agora() };
}
// Etiqueta oficial em PDF. Os Correios geram em segundo plano: pede uma vez, guarda o recibo e baixa quando ficar pronta.
async function etiquetaCorreios(env, id, k, autorId) {
  const { p, e } = await envioDoPedido(env, id, k, autorId), pre = e && e.prepostagem;
  if (!pre || !pre.id) throw new Falha('Este envio não está registrado nos Correios.', 404);
  if (p.status === 'cancelado') throw new Falha('Este pedido foi cancelado.', 409);
  const cancelada = () => new Falha('Os Correios cancelaram esta etiqueta. ' + (autorId === null ? 'Clique em "Gerar nova etiqueta".' : 'Peça outra à equipe da Soluções Omega.'), 409);
  if (etiquetaMorta(e)) throw cancelada();
  let recibo = pre.recibo || '', msg = '';
  for (let t = 0; t < 5; t++) {
    if (!recibo) {
      const s = await correiosEnviar(env, 'POST', '/prepostagem/v1/prepostagens/rotulo/assincrono/pdf', { idsPrePostagem: [pre.id], tipoRotulo: 'P', formatoRotulo: 'ET', imprimeRemetente: 'S', layoutImpressao: 'PADRAO' });
      recibo = s.ok && s.d && s.d.idRecibo ? String(s.d.idRecibo) : ''; if (!recibo) { msg = correiosMsg(s.d, 'erro ' + s.status); break; }
      await mudarPedido(env, id, (x) => { const y = (x.envios || []).find((z) => z.k === k); if (!y || !y.prepostagem) return false; y.prepostagem.recibo = recibo; });
    }
    await new Promise((z) => setTimeout(z, 1500));
    const b = await correiosEnviar(env, 'GET', '/prepostagem/v1/prepostagens/rotulo/download/assincrono/' + encodeURIComponent(recibo));
    if (b.ok && b.d && b.d.dados) {
      const s = atob(b.d.dados), a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
      return new Response(a, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="etiqueta-' + id + '.pdf"', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
    }
    msg = correiosMsg(b.d, 'erro ' + b.status);
    if (!/PPN-291/.test(msg)) { recibo = ''; await mudarPedido(env, id, (x) => { const y = (x.envios || []).find((z) => z.k === k); if (!y || !y.prepostagem) return false; delete y.prepostagem.recibo; }); }
  }
  // Sem o PDF: confere no rastreio se foi porque os Correios cancelaram a etiqueta, para dizer o motivo certo.
  const visto = { rastreio: pre.codigo };
  try { await rastrearCorreiosPedido(env, visto); } catch (x) { console.error('rastreio da etiqueta', x); }
  if (visto.etiquetaCancelada) {
    await mudarPedido(env, id, (x) => {
      const y = (x.envios || []).find((z) => z.k === k); if (!y || y.rastreio !== pre.codigo) return false;
      y.etiquetaCancelada = true; y.rastreioEventos = visto.rastreioEventos; y.rastreioUltimo = visto.rastreioUltimo; desfazerEnviado(x, y);
    });
    throw cancelada();
  }
  throw new Falha(recibo ? 'A etiqueta ainda não está pronta nos Correios. Tente de novo em um minuto.' : 'Os Correios não liberaram a etiqueta. Resposta deles: ' + String(msg).slice(0, 300), 503);
}
// ---------------------------------------------------------------- Pagar.me (pedido com checkout, API v5)
// Docs: docs.pagar.me/reference/checkout-2. O aviso (webhook) só diz qual pedido olhar: situação e valor são
// sempre lidos na API com a chave secreta, então um aviso falso não libera nada.
function pgmChave(env) { return String(env.PAGARME_SECRET_KEY || '').trim(); }
function temPagarme(env) { return !!pgmChave(env); }
// Com a chave de teste qualquer pessoa "pagaria" com cartão falso: ela só vale para o botão de teste do ADM.
function pagarmeDeTeste(env) { return /^sk_test_/i.test(pgmChave(env)); }
async function pgmApi(env, metodo, caminho, corpoReq) {
  const res = await fetch('https://api.pagar.me/core/v5' + caminho, { method: metodo, signal: AbortSignal.timeout(15000), headers: { 'Authorization': 'Basic ' + btoa(pgmChave(env) + ':'), 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': 'loja-livros/1.0' }, body: corpoReq ? JSON.stringify(corpoReq) : undefined });
  const d = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, d };
}
function clientePagarme(p) {
  const c = p.cliente || {}, e = p.entrega || {}, so = (v) => String(v || '').replace(/\D/g, ''), cpf = so(c.cpf), tel = so(c.whats).replace(/^55(?=\d{10,11}$)/, ''), cep = so(e.cep);
  const r = { name: texto(c.nome, 64).trim() || 'Cliente', email: texto(c.email, 64).trim() || undefined, type: 'individual' };
  if (cpf.length === 11) { r.document = cpf; r.document_type = 'CPF'; }
  if (/^\d{10,11}$/.test(tel)) r.phones = { mobile_phone: { country_code: '55', area_code: tel.slice(0, 2), number: tel.slice(2) } };
  if (cep.length === 8 && e.rua && e.cidade && /^[A-Za-z]{2}$/.test(e.uf || '')) {
    const limpo = (v, n) => texto(v, n).replace(/,/g, ' ').trim();
    r.address = { line_1: [limpo(e.num, 15) || 'S/N', limpo(e.rua, 150), limpo(e.bairro, 60)].filter(Boolean).join(', '), line_2: limpo(e.comp, 100) || undefined, zip_code: cep, city: texto(e.cidade, 64).trim(), state: e.uf.toUpperCase(), country: 'BR' };
  }
  return r;
}
async function criarLinkPagarme(env, p, total) {
  const valor = Math.round(total * 100), max = (await pagamentoSalvo(env)).pagarmeParcelas, parcelas = [];
  // Parcelas sem juros para o comprador, de pelo menos R$ 5,00 cada. O máximo é escolhido no ADM.
  for (let n = 1; n <= max && (n === 1 || valor / n >= 500); n++) parcelas.push({ number: n, total: valor });
  const r = await pgmApi(env, 'POST', '/orders', {
    code: p.id, items: [{ code: p.id, description: 'Pedido ' + p.id + ' - Soluções Omega Livros', quantity: 1, amount: valor }],
    customer: clientePagarme(p),
    payments: [{ payment_method: 'checkout', amount: valor, checkout: {
      accepted_payment_methods: { pix: ['pix'], cartao: ['credit_card'], boleto: ['boleto'] }[p.forma] || ['pix', 'credit_card', 'boleto'], customer_editable: true, billing_address_editable: true, skip_checkout_success_page: true,
      success_url: siteLivros(env) + '/livros.html?pedido=' + encodeURIComponent(p.id),
      credit_card: { capture: true, statement_descriptor: 'SOLUCOESOMEGA', installments: parcelas },
      pix: { expires_in: 86400 },
      boleto: { instructions: 'Pagar até o vencimento', due_at: new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 19) + 'Z' }
    } }]
  });
  const link = r.d && r.d.checkouts && r.d.checkouts[0] && r.d.checkouts[0].payment_url;
  if (!r.ok || !/^https:/.test(link || '')) {
    const bruto = JSON.stringify((r.d && (r.d.errors || r.d.message) ? { message: r.d.message, errors: r.d.errors } : { status: r.d && r.d.status }) || {}).slice(0, 400); console.error('Pagar.me', r.status, bruto);
    if (r.status === 401 || r.status === 403) throw new Error('A Pagar.me recusou a chave (' + r.status + '). Confira se PAGARME_SECRET_KEY é a chave secreta (começa com sk_) e se a lista de IPs permitidos está vazia no painel da Pagar.me. Resposta: ' + bruto);
    throw new Error('A Pagar.me recusou a cobrança (' + r.status + '): ' + bruto);
  }
  p.pagarmeId = r.d.id; p.pagarmeIds = Object.assign({}, p.pagarmeIds, { ['pagarme' + (p.forma ? ':' + p.forma : '')]: r.d.id });
  return link;
}
function idsPagarme(p) { return [...new Set(Object.values(p.pagarmeIds || {}).concat(p.pagarmeId || []))].filter(Boolean); }
async function lerPedidoPagarme(env, orId) {
  if (!temPagarme(env) || !/^or_[A-Za-z0-9]{8,48}$/.test(String(orId || ''))) return null;
  const r = await pgmApi(env, 'GET', '/orders/' + orId);
  if (r.status === 404) return null;
  if (!r.ok || !r.d) throw new Error('Pagar.me respondeu ' + r.status);
  return r.d;
}
async function conferirPagarme(env, orId, pedidoId) {
  if (pagarmeDeTeste(env)) return null;
  const o = await lerPedidoPagarme(env, orId); if (!o) return null;
  const id = String(o.code || '');
  if (o.id !== orId || !/^OM[\w]{5,20}$/.test(id) || (pedidoId && id !== pedidoId) || (o.currency && o.currency !== 'BRL')) return null;
  const cs = Array.isArray(o.charges) ? o.charges : [], pagas = cs.filter((c) => c && (c.status === 'paid' || c.status === 'overpaid'));
  if (!pagas.length) {
    // Nada mais está pago: se este pedido tinha sido pago por aqui, o valor foi devolvido ou contestado.
    const volta = cs.some((c) => c && c.status === 'chargedback') ? 'charged_back' : cs.some((c) => c && /^(canceled|refunded)$/.test(c.status)) ? 'refunded' : '';
    if (!volta) return null;
    const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first(), p = row && JSON.parse(row.dados), po = p && p.pagamentoOnline;
    if (!po || !po.pago || po.transacao !== orId) return null;
    if (po.devolvido !== volta) { po.devolvido = volta; await gravarPedido(env, p); }
    if (volta === 'refunded' && p.status === 'pago' && !p.pagamentosDuplicados) await cancelarPedido(env, id, 'reembolso', 'Valor devolvido na Pagar.me', ['pago']);
    return null;
  }
  const cent = pagas.reduce((a, c) => a + (Number(c.paid_amount) || Number(c.amount) || 0), 0), c0 = pagas[0];
  return liquidarPedido(env, id, { gateway: 'pagarme', centavos: cent, valor: cent / 100, metodo: String(c0.payment_method || ''), parcelas: (c0.last_transaction && c0.last_transaction.installments) || 1, transacao: orId });
}
async function webhookPagarme(req, env) {
  let b = {}; try { b = JSON.parse(await req.text() || '{}'); } catch (e) {}
  const d = (b && b.data) || {}, orId = [d.id, d.order && d.order.id, d.order_id].find((x) => /^or_/.test(String(x || '')));
  if (!orId) return json({ ok: true, ignorado: true });
  // Em caso de falha responde erro, para a Pagar.me repetir o aviso.
  try { await conferirPagarme(env, String(orId)); } catch (e) { console.error('webhook pagar.me', e && e.message || e); return json({ ok: false }, 500); }
  return json({ ok: true });
}
// Reserva para o caso de um aviso se perder: a cada 2 horas confere os pedidos dos últimos 7 dias que ainda esperam pagamento.
async function conferirPendentesPagarme(env) {
  if (!temPagarme(env) || pagarmeDeTeste(env)) return;
  const rs = await env.DB.prepare("SELECT dados FROM pedidos WHERE criado > ? AND dados LIKE '%\"pagarmeId\"%' AND dados LIKE '%\"status\":\"aguardando_pagamento\"%' ORDER BY criado DESC LIMIT 15").bind(new Date(Date.now() - 7 * 864e5).toISOString()).all();
  for (const x of rs.results) { const p = JSON.parse(x.dados); if (p.status !== 'aguardando_pagamento') continue; for (const orId of idsPagarme(p)) { try { if (await conferirPagarme(env, orId, p.id)) break; } catch (e) { console.error('pendente pagar.me', p.id, e && e.message || e); } } }
}
async function pagarmeTeste(env) {
  if (!temPagarme(env)) return json({ ok: false, erro: 'PAGARME_SECRET_KEY não está definida neste Worker. Crie o Secret em Settings > Variables and Secrets e faça um novo deploy.' });
  if (!/^sk_/.test(pgmChave(env))) return json({ ok: false, erro: 'A chave salva não começa com sk_. Copie a chave secreta (não a pública, pk_).' });
  try { return json({ ok: true, teste: pagarmeDeTeste(env), link: await criarLinkPagarme(env, { id: 'TESTE' + String(Date.now()).slice(-6), cliente: { nome: 'Teste do site', email: 'contato@solucoesomega.com.br' } }, 1) }); }
  catch (e) { return json({ ok: false, erro: String(e && e.message || e) }); }
}
// Operadora de pagamento: quem escolhe é o ADM. O comprador escolhe Pix, cartão ou boleto e nunca vê o nome da operadora
// no site (na página de pagamento, que é da operadora, a marca dela aparece).
const OPERADORAS = { mercadopago: 'Mercado Pago', pagarme: 'Pagar.me', infinitepay: 'InfinitePay' };
const FORMAS_PG = { pix: 'Pix', cartao: 'Cartão de crédito', boleto: 'Boleto' };
function parcelasPagarme(v, padrao) { return Math.min(12, Math.max(1, parseInt(v, 10) || padrao || 1)); }
function formasLigadas(f) { const r = {}; Object.keys(FORMAS_PG).forEach((k) => { r[k] = !f || f[k] !== false; }); return r; }
function operadorasProntas(env) {
  return { mercadopago: temMercadoPago(env), pagarme: temPagarme(env) && !pagarmeDeTeste(env), infinitepay: temInfinitePay(env) };
}
async function pagamentoSalvo(env) {
  const row = await env.DB.prepare("SELECT dados FROM config WHERE chave = 'pagamento'").first(); let d = {}; try { d = JSON.parse(row.dados) || {}; } catch (e) {}
  const prontas = operadorasProntas(env);
  // Nada escolhido ainda: vale a primeira configurada no Cloudflare que não estava desligada na versão anterior do ADM.
  const principal = OPERADORAS[d.principal] ? d.principal : Object.keys(OPERADORAS).find((k) => prontas[k] && d[k] !== false) || '';
  return { principal, reserva: OPERADORAS[d.reserva] && d.reserva !== principal ? d.reserva : '', pagarmeParcelas: parcelasPagarme(d.pagarmeParcelas), mpParcelas: parcelasPagarme(d.mpParcelas, 12), formas: formasLigadas(d.formas) };
}
// Operadoras em uso, na ordem: a principal e, se houver, a reserva.
async function gatewaysAtivos(env) {
  const c = await pagamentoSalvo(env), prontas = operadorasProntas(env);
  const parcelas = { mercadopago: c.mpParcelas, pagarme: c.pagarmeParcelas, infinitepay: 12 };
  // A InfinitePay não tem boleto. "semJuros" só quando quem define isso é o site (Pagar.me).
  return [c.principal, c.reserva].filter((k) => k && prontas[k]).map((k) => ({ k, formas: Object.keys(FORMAS_PG).filter((f) => c.formas[f] && !(f === 'boleto' && k === 'infinitepay')).map((f) => Object.assign({ k: f, nome: FORMAS_PG[f], desc: { pix: 'Aprovação na hora', cartao: 'Crédito', boleto: 'Aprovação em até 3 dias úteis' }[f] }, f === 'cartao' ? { parcelas: parcelas[k], semJuros: k === 'pagarme' } : {})) })).filter((g) => g.formas.length);
}
async function salvarPagamento(req, env) {
  const x = (await corpo(req)).dados || {}, prontas = operadorasProntas(env);
  const d = { principal: OPERADORAS[x.principal] ? x.principal : '', reserva: OPERADORAS[x.reserva] ? x.reserva : '', pagarmeParcelas: parcelasPagarme(x.pagarmeParcelas), mpParcelas: parcelasPagarme(x.mpParcelas, 12), formas: formasLigadas(x.formas) };
  if (!Object.values(d.formas).some(Boolean)) throw new Falha('Deixe ligada pelo menos uma forma: Pix, cartão ou boleto.');
  if (d.principal === 'infinitepay' && !d.formas.pix && !d.formas.cartao) throw new Falha('A InfinitePay não tem boleto. Ligue Pix ou cartão.');
  if (!d.principal) throw new Falha('Escolha a operadora que recebe os pagamentos.');
  if (d.reserva === d.principal) throw new Falha('A operadora reserva precisa ser diferente da principal.');
  for (const k of [d.principal, d.reserva]) if (k && !prontas[k]) throw new Falha(k === 'pagarme' && pagarmeDeTeste(env) ? 'A chave da Pagar.me no Cloudflare é a de teste. Troque pela de produção antes de escolher.' : OPERADORAS[k] + ' ainda não está configurada no Cloudflare.');
  await gravarConfigObj(env, 'pagamento', d); return json({ dados: d });
}
// Abre a cobrança na operadora principal; se ela recusar, tenta a reserva e deixa o motivo anotado para o ADM.
async function abrirPagamento(env, p, gateways) {
  let falha = null;
  if (p.forma && gateways[0] && !gateways[0].formas.some((f) => f.k === p.forma)) p.forma = '';
  for (const g of gateways) {
    if (p.forma && !g.formas.some((f) => f.k === p.forma)) continue;   // a reserva pode não ter boleto
    try { const link = await abrirCobranca(env, p, g.k); if (falha) p.pagamentoReserva = String(falha.message || falha).slice(0, 400); else delete p.pagamentoReserva; return link; }
    catch (e) { console.error('pagamento', g.k, e && e.message || e); falha = falha || e; }
  }
  throw falha || new Error('O pagamento online ainda não está ligado.');
}

// ---------------------------------------------------------------- comissão e repasses aos autores
// Regra (Painel ADM → Repasses): comissão do marketplace em % de cada produto, taxa do gateway em % (Pix e cartão),
// quem paga a taxa e com quem fica o frete. Cada pedido pago guarda a regra do dia: mudar a regra não mexe no passado.
const REGRA_PADRAO = { comissao: 8, taxaPix: 0, taxaCartao: 0, taxaPaga: 'autor', freteFica: 'marketplace' };
function numFaixa(v, min, max, pad) { const n = parseFloat(String(v == null ? '' : v).replace(',', '.')); return isFinite(n) ? Math.min(max, Math.max(min, n)) : pad; }
function centavos(v) { return Math.round((Number(v) || 0) * 100) / 100; }
async function regraRepasse(env) {
  const row = await env.DB.prepare("SELECT dados FROM config WHERE chave = 'repasses'").first();
  let d = {}; try { d = row ? JSON.parse(row.dados) : {}; } catch (e) {}
  if (Array.isArray(d)) d = {};
  return {
    comissao: numFaixa(d.comissao, 0, 100, REGRA_PADRAO.comissao),
    taxaPix: numFaixa(d.taxaPix, 0, 30, REGRA_PADRAO.taxaPix),
    taxaCartao: numFaixa(d.taxaCartao, 0, 30, REGRA_PADRAO.taxaCartao),
    taxaPaga: ['autor', 'meio', 'marketplace'].includes(d.taxaPaga) ? d.taxaPaga : REGRA_PADRAO.taxaPaga,
    freteFica: ['marketplace', 'autor'].includes(d.freteFica) ? d.freteFica : REGRA_PADRAO.freteFica
  };
}
async function salvarRegraRepasse(req, env) {
  const b = await corpo(req), x = b.dados && typeof b.dados === 'object' && !Array.isArray(b.dados) ? b.dados : {};
  const regra = {
    comissao: numFaixa(x.comissao, 0, 100, REGRA_PADRAO.comissao),
    taxaPix: numFaixa(x.taxaPix, 0, 30, 0), taxaCartao: numFaixa(x.taxaCartao, 0, 30, 0),
    taxaPaga: ['autor', 'meio', 'marketplace'].includes(x.taxaPaga) ? x.taxaPaga : 'autor',
    freteFica: ['marketplace', 'autor'].includes(x.freteFica) ? x.freteFica : 'marketplace'
  };
  await env.DB.prepare('INSERT INTO config (chave, dados, atualizado) VALUES (?, ?, ?) ON CONFLICT(chave) DO UPDATE SET dados = excluded.dados, atualizado = excluded.atualizado').bind('repasses', JSON.stringify(regra), agora()).run();
  return json({ dados: regra });
}
// Divide um pedido pago por autor. Preços vêm do banco (como no total do servidor); vale presente usado
// como desconto fica por conta do marketplace (o autor recebe pelo preço do livro). O cupom segue o que foi
// escolhido ao criá-lo: por conta do marketplace ou descontado dos autores, na proporção de cada livro.
async function calcularRepasse(env, p, regraDada) {
  const regra = regraDada || await regraRepasse(env);
  const metodo = String((p.pagamentoOnline && p.pagamentoOnline.metodo) || '').toLowerCase();
  const po = p.pagamentoOnline || {};
  const taxaPct = po.taxaReal > 0 && po.valor > 0 ? Math.round(po.taxaReal / po.valor * 10000) / 100 : /pix/.test(metodo) ? regra.taxaPix : (/cred|card|cart/.test(metodo) ? regra.taxaCartao : regra.taxaPix);
  const contas = {}, autores = {};
  let fisicoTotal = 0;
  for (const i of (p.itens || [])) {
    if (!i || i.tipo === 'vale' || !i.autorId) continue;
    if (!(i.autorId in contas)) { const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(i.autorId).first(); contas[i.autorId] = row ? JSON.parse(row.dados) : null; }
    const u = contas[i.autorId] || {};
    const l = (u.livros || []).find((x) => x.id === i.livroId) || {};
    const fmt = i.formato || l.formato || 'fisico';
    const qtd = Math.max(1, Math.min(999, parseInt(i.qty, 10) || 1));
    const pr = l.formatos && l.formatos[fmt] && Number(l.formatos[fmt].preco) > 0 ? Number(l.formatos[fmt].preco) : (Number(l.preco) || Number(i.preco) || 0);
    const a = autores[i.autorId] || (autores[i.autorId] = { nome: u.nome || i.autor || '', bruto: 0, fisico: 0, itens: [] });
    a.bruto += pr * qtd * fatorCupomAutor(p, i.autorId, i.livroId); if (fmt !== 'ebook' && fmt !== 'audio') { a.fisico += pr * qtd; fisicoTotal += pr * qtd; }
    a.itens.push({ titulo: texto(i.titulo || l.titulo, 120), formato: fmt, qtd, preco: centavos(pr) });
  }
  const frete = p.frete ? Number(p.frete.valorConferido != null ? p.frete.valorConferido : p.frete.valor) || 0 : 0;
  // Frete por grupo: a taxa fixa definida pelo próprio autor (ou no livro dele) é do autor, que paga a postagem.
  // O resto segue a regra "frete fica com" do Painel ADM.
  const freteDe = (id, a) => {
    if (!(p.frete && p.frete.modo === 'grupos')) return regra.freteFica === 'autor' && fisicoTotal > 0 ? centavos(frete * a.fisico / fisicoTotal) : 0;
    return centavos((p.frete.grupos || []).reduce((soma, g) => {
      const x = g.porAutor && g.porAutor[id]; if (!x || !g.valor) return soma;
      if (g.centro) return soma;   // quem posta é a plataforma: o frete fica com ela
      const doAutor = (g.nivel !== 'loja' && g.modo === 'fixo') || regra.freteFica === 'autor'; if (!doAutor) return soma;
      const nomes = Object.keys(g.porAutor), tot = nomes.reduce((t, n) => t + g.porAutor[n].valor, 0);
      return soma + (tot > 0 ? g.valor * x.valor / tot : g.valor / nomes.length);
    }, 0));
  };
  const saida = {};
  for (const id of Object.keys(autores)) {
    const a = autores[id], u = contas[id] || {};
    const pct = u.repasse && u.repasse.comissao != null && u.repasse.comissao !== '' ? numFaixa(u.repasse.comissao, 0, 100, regra.comissao) : regra.comissao;
    const bruto = centavos(a.bruto);
    const comissao = centavos(bruto * pct / 100);
    const freteAutor = freteDe(id, a);
    const taxaTotal = (bruto + freteAutor) * taxaPct / 100;
    const taxa = centavos(regra.taxaPaga === 'autor' ? taxaTotal : regra.taxaPaga === 'meio' ? taxaTotal / 2 : 0);
    saida[id] = { nome: texto(a.nome, 120), itens: a.itens, bruto, comissaoPct: pct, comissao, taxa, frete: freteAutor,
      liquido: centavos(bruto - comissao - taxa + freteAutor), status: 'pendente' };
  }
  return { regra: Object.assign({}, regra, { taxaPct, metodo: metodo || 'não informado' }), calculadoEm: agora(), autores: saida };
}
const PAGO_RE = /pago|confirmad|enviad|entreg/i;
async function adminRepasses(env) {
  const rs = await env.DB.prepare('SELECT dados FROM pedidos ORDER BY criado DESC LIMIT 2000').all();
  const regra = await regraRepasse(env);
  const linhas = [], contasPix = {};
  for (const x of rs.results) {
    const p = JSON.parse(x.dados);
    if (!PAGO_RE.test(String(p.status || ''))) continue;
    if (!p.repasse) {   // pedido pago antes desta versão: calcula agora com a regra atual e guarda
      try { p.repasse = await calcularRepasse(env, p, regra); await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), p.id).run(); } catch (e) { console.error('repasse', p.id, e); continue; }
    }
    for (const aid of Object.keys(p.repasse.autores || {})) {
      const a = p.repasse.autores[aid];
      linhas.push(Object.assign({ pedidoId: p.id, data: p.pagoEm || p.criadoEm || '', autorId: aid, cliente: (p.cliente && p.cliente.nome) || '', metodo: p.repasse.regra && p.repasse.regra.metodo }, a));
      if (!(aid in contasPix)) { const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(aid).first(); const u = row ? JSON.parse(row.dados) : {}; contasPix[aid] = { nome: u.nome || a.nome, pix: (u.repasse && u.repasse.pix) || '', titular: (u.repasse && u.repasse.titular) || '' }; }
    }
  }
  return json({ regra, linhas, autores: contasPix });
}
async function adminMarcarRepasse(req, env, pedidoId, autorId) {
  const b = await corpo(req);
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(pedidoId).first();
  if (!row) throw new Falha('Pedido não encontrado.', 404);
  const p = JSON.parse(row.dados);
  const a = p.repasse && p.repasse.autores && p.repasse.autores[autorId];
  if (!a) throw new Falha('Este pedido não tem repasse para esse autor.', 404);
  if (b.repassado) { a.status = 'repassado'; a.repassadoEm = agora(); a.obs = texto(b.obs, 200); }
  else { a.status = 'pendente'; delete a.repassadoEm; delete a.obs; }
  await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), pedidoId).run();
  return json({ ok: true, linha: a });
}
async function adminRecalcularRepasse(env, pedidoId) {
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(pedidoId).first();
  if (!row) throw new Falha('Pedido não encontrado.', 404);
  const p = JSON.parse(row.dados);
  if (p.repasse && Object.values(p.repasse.autores || {}).some((a) => a.status === 'repassado')) throw new Falha('Já existe repasse marcado como feito neste pedido. Desmarque antes de recalcular.', 409);
  p.repasse = await calcularRepasse(env, p);
  await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), pedidoId).run();
  return json({ ok: true, repasse: p.repasse });
}

// ---------------------------------------------------------------- e-mail
async function enviarEmail(env, para, assunto, html) {
  const de = env.EMAIL_REMETENTE || 'Soluções Omega Livros <livros@solucoesomega.com.br>';
  try {
    if (env.RESEND_API_KEY) {
      const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Authorization': 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: de, to: [para], subject: assunto, html }) });
      if (!r.ok) console.error('Resend', r.status, await r.text());
      return r.ok;
    }
    if (env.BREVO_API_KEY) {
      const m = de.match(/^(.*?)\s*<([^>]+)>$/) || [null, 'Soluções Omega Livros', de];
      const r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: JSON.stringify({ sender: { name: m[1] || 'Soluções Omega Livros', email: m[2] }, to: [{ email: para }], subject: assunto, htmlContent: html }) });
      if (!r.ok) console.error('Brevo', r.status, await r.text());
      return r.ok;
    }
  } catch (e) { console.error('email', e); }
  return false;
}
// ---------------------------------------------------------------- e-mails da marca
// Layout único dos e-mails: fundo claro, faixa azul-marinho com o título e botão amarelo.
// Nunca leva senha no e-mail.
function emailPadrao(env, titulo, corpo, botao) {
  const site = siteLivros(env), logo = site + '/assets/img/logo-livros.png';
  const btn = botao ? '<p style="margin:26px 0 8px;text-align:center"><a href="' + botao.link + '" style="display:inline-block;background:#f7c52b;color:#0b2a4a;padding:13px 26px;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">' + escHtml(botao.texto) + '</a></p>' : '';
  return '<!doctype html><html lang="pt-BR"><body style="margin:0;padding:0;background:#f3f5f9;font-family:Arial,Helvetica,sans-serif;color:#0b2a4a">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f9;padding:24px 12px"><tr><td align="center">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden">' +
    '<tr><td style="background:#ffffff;padding:22px 24px;text-align:center;border-bottom:4px solid #f7c52b"><img src="' + logo + '" alt="Soluções Omega" width="180" style="max-width:180px;height:auto;display:inline-block;border:0"></td></tr>' +
    '<tr><td style="background:#0b2a4a;padding:18px 24px;text-align:center"><h1 style="margin:0;font-size:20px;line-height:1.3;color:#ffffff;font-weight:700">' + escHtml(titulo) + '</h1></td></tr>' +
    '<tr><td style="padding:26px 24px;font-size:15px;line-height:1.6;color:#1f2937">' + corpo + btn + '</td></tr>' +
    '<tr><td style="background:#0b2a4a;padding:16px 24px;text-align:center;font-size:12px;line-height:1.5;color:#cfd8e6">Soluções Omega · Conecta · Soluciona · Impulsiona<br>Mensagem automática. Dúvidas? Fale com a gente pelo site.</td></tr>' +
    '</table></td></tr></table></body></html>';
}
function emailBoasVindasConta(env, u) {
  const nome = String(u.nome || '').split(' ')[0];
  const corpo = '<p style="margin:0 0 12px">Olá' + (nome ? ', ' + escHtml(nome) : '') + '! Que bom ter você na Soluções Omega.</p>' +
    '<p style="margin:0 0 12px">Recebemos o seu cadastro. Antes de aparecer no site, a nossa equipe confere as suas informações. Isso costuma levar pouco tempo, e avisaremos por e-mail quando tudo estiver liberado.</p>' +
    '<p style="margin:0 0 12px">Enquanto isso, você já pode entrar no Painel do Prestador com o seu e-mail e a senha que escolheu.</p>' +
    '<p style="margin:0;font-size:13px;color:#555">Não reconhece este cadastro? Ignore esta mensagem ou responda este e-mail.</p>';
  return enviarEmail(env, u.email, 'Bem-vindo à Soluções Omega', emailPadrao(env, 'Bem-vindo à Soluções Omega', corpo, { link: siteLivros(env) + '/painel-prestador.html', texto: 'Entrar no painel' }));
}
function emailContaAprovada(env, u) {
  const nome = String(u.nome || '').split(' ')[0];
  const corpo = '<p style="margin:0 0 12px">Olá' + (nome ? ', ' + escHtml(nome) : '') + '! Boa notícia: o seu cadastro na Soluções Omega foi aprovado.</p>' +
    '<p style="margin:0 0 12px">Você já pode entrar no Painel do Prestador com o seu e-mail e a sua senha para conferir e completar as suas informações.</p>';
  return enviarEmail(env, u.email, 'Seu cadastro foi aprovado', emailPadrao(env, 'Cadastro aprovado', corpo, { link: siteLivros(env) + '/painel-prestador.html', texto: 'Entrar no painel' }));
}
function emailBoasVindasLeitor(env, email, nome) {
  const n = String(nome || '').split(' ')[0];
  const corpo = '<p style="margin:0 0 12px">Olá' + (n ? ', ' + escHtml(n) : '') + '! Sua conta de leitor está criada.</p>' +
    '<p style="margin:0 0 12px">Os livros que você comprar ficam guardados em <strong>Meus livros</strong>. Para ver, entre com o seu e-mail (<strong>' + escHtml(email) + '</strong>) e a senha que você escolheu na compra.</p>' +
    '<p style="margin:0;font-size:13px;color:#555">Esqueceu a senha? Use "Esqueci minha senha" na tela de entrada.</p>';
  return enviarEmail(env, email, 'Bem-vindo à Soluções Omega', emailPadrao(env, 'Bem-vindo à Soluções Omega', corpo, { link: siteLivros(env) + '/livros.html?meus=1', texto: 'Ir para Meus livros' }));
}
function emailRecuperarSenha(env, email, nome, tipo, link) {
  const n = String(nome || '').split(' ')[0];
  const quem = tipo === 'conta' ? 'do seu acesso ao <strong>Painel do Prestador</strong>' : 'da sua conta de leitor';
  const corpo = '<p style="margin:0 0 12px">Olá' + (n ? ', ' + escHtml(n) : '') + '! Recebemos um pedido para criar uma nova senha ' + quem + ' na Soluções Omega.</p>' +
    '<p style="margin:0 0 12px">Clique no botão abaixo e escolha uma senha nova.</p>' +
    '<p style="margin:0;font-size:13px;color:#555">O link vale por 1 hora e só pode ser usado uma vez. Se não foi você que pediu, ignore este e-mail: sua senha atual continua valendo.</p>';
  return enviarEmail(env, email, 'Soluções Omega: criar nova senha', emailPadrao(env, 'Criar nova senha', corpo, { link: link, texto: 'Criar nova senha' }));
}
function escHtml(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
async function emailLivrosLiberados(env, p, leituras) {
  const para = (p.cliente && p.cliente.email) || p.leitorEmail;
  if (!para || !leituras || !leituras.length) return false;
  const site = siteLivros(env), nome = String((p.cliente && p.cliente.nome) || '').split(' ')[0];
  const lista = leituras.map((l) => '<tr><td style="padding:12px 0;border-bottom:1px solid #eee"><strong>' + escHtml(l.titulo || 'Seu livro') + '</strong>' + (l.formato === 'audio' ? ' (audiolivro)' : '') +
    '<br><a href="' + site + '/ler.html?chave=' + encodeURIComponent(l.codigo) + '" style="display:inline-block;margin-top:8px;background:#f5b800;color:#0b1f3a;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:bold">' + (l.formato === 'audio' ? 'Ouvir agora' : 'Ler agora') + '</a>' +
    ' <a href="' + site + '/api/baixar/' + encodeURIComponent(l.codigo) + '" style="display:inline-block;margin-top:8px;background:#0b1f3a;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:bold">' + (l.formato === 'audio' ? 'Baixar audiolivro' : 'Baixar e-book') + '</a>' +
    '<br><span style="font-size:12px;color:#666">Chave de leitura: ' + escHtml(l.codigo) + '</span></td></tr>').join('');
  const html = '<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#0b1f3a">' +
    '<h2 style="margin:0 0 8px">Pagamento confirmado! 📚</h2><p>Olá' + (nome ? ', ' + escHtml(nome) : '') + '! Recebemos o pagamento do pedido <strong>' + escHtml(p.id) + '</strong>. Seus livros já estão liberados:</p>' +
    '<table style="width:100%;border-collapse:collapse">' + lista + '</table>' +
    '<p style="margin-top:18px;font-size:13px;color:#444">O e-book baixado é um arquivo EPUB. Ele abre no Google Play Livros, no Apple Livros e em outros leitores digitais. Os links são só seus: não compartilhe.</p><p>Eles também ficam guardados na sua conta: entre em <a href="' + site + '/livros.html?meus=1">Meus livros</a> com o e-mail <strong>' + escHtml(para) + '</strong> e a senha que você criou na compra.</p>' +
    '<p style="font-size:12px;color:#888">Soluções Omega Livros · Dúvidas? Responda este e-mail.</p></div>';
  return enviarEmail(env, para, 'Seus livros do pedido ' + p.id + ' estão liberados', html);
}
