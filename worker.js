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
//   SITE_LIVROS          (Text)   — opcional, padrão https://livros.solucoesomega.com.br
//   RESEND_API_KEY       (Secret) — chave do Resend (resend.com) para mandar os e-mails; ou
//   BREVO_API_KEY        (Secret) — chave do Brevo (brevo.com), se preferir esse serviço
//   EMAIL_REMETENTE      (Text)   — ex.: Soluções Omega Livros <livros@solucoesomega.com.br> (domínio verificado no serviço)

const MAX_BODY = 45 * 1024 * 1024;   // tamanho máximo de uma requisição
const MAX_MIDIA = 15 * 1024 * 1024;  // tamanho máximo de um arquivo (imagem, vídeo ou PDF)
const PARTE = 1800 * 1024;           // D1 aceita até 2 MB por valor; arquivos maiores são divididos
const SESSAO_DIAS = 30;
const CONFIG_OK = ['banners_servicos', 'banners_livros', 'ocultos', 'catalogo', 'repasses'];

const VERSAO_WORKER = '2026-12-14 Repasses-comissao';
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
  'CREATE TABLE IF NOT EXISTS leituras (codigo TEXT PRIMARY KEY, dados TEXT NOT NULL, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS arquivos (id TEXT PRIMARY KEY, dono TEXT NOT NULL, nome TEXT, mime TEXT, tamanho INTEGER, protegido INTEGER NOT NULL DEFAULT 0, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS leitores (email TEXT PRIMARY KEY, pwd TEXT NOT NULL, dados TEXT NOT NULL, criado TEXT)',
  'CREATE TABLE IF NOT EXISTS sessoes_leitor (token TEXT PRIMARY KEY, email TEXT NOT NULL, expira INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS leitor_chaves (email TEXT NOT NULL, codigo TEXT NOT NULL, criado TEXT, PRIMARY KEY (email, codigo))',
  'CREATE TABLE IF NOT EXISTS redefinicoes (token TEXT PRIMARY KEY, tipo TEXT NOT NULL, alvo TEXT NOT NULL, expira INTEGER NOT NULL)',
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
  if (p === '/api/logout' && m === 'POST') { const t = bearer(req); if (t) await env.DB.prepare('DELETE FROM sessoes WHERE token = ?').bind(await sha(t)).run(); return json({ ok: true }); }
  if (p === '/api/vale/validar' && m === 'POST') return validarVale(req, env);
    if ((r = p.match(/^\/api\/leitura\/([A-Za-z0-9]{10,24})$/)) && m === 'GET') return abrirLeitura(env, r[1].toUpperCase());
  if (p === '/api/pedidos' && m === 'POST') return novoPedido(req, env);
  if (p === '/api/diagnostico' && m === 'GET') {
    // Só diz SE cada variável existe (sim/não), nunca o valor.
    const nomes = ['INFINITEPAY_HANDLE', 'INFINITEPAY_API_KEY', 'CORREIOS_USUARIO', 'CORREIOS_SENHA_API', 'CORREIOS_CARTAO', 'CORREIOS_CEP_ORIGEM', 'RESEND_API_KEY', 'BREVO_API_KEY', 'EMAIL_REMETENTE', 'ADMIN_KEY'];
    const vars = {}; nomes.forEach((k) => { vars[k] = env[k] ? 'sim' : 'NÃO'; });
    return json({ versao: VERSAO_WORKER, banco: !!env.DB, arquivos: !!env.ASSETS, r2: !!env.R2, variaveis: vars });
  }
  if (p === '/api/pagamento/estado' && m === 'GET') return json({ ok: true, online: temInfinitePay(env), email: !!(env.RESEND_API_KEY || env.BREVO_API_KEY) });
  if (p === '/api/infinitepay/webhook' && m === 'POST') return webhookInfinitePay(req, env);
  if ((r = p.match(/^\/api\/pedidos\/(OM[\w]{5,20})\/pagar$/)) && m === 'POST') { await limitar(env, 'pagar:' + ip(req), 20, 600, 'Muitas tentativas. Aguarde alguns minutos.'); return json(await pagarDeNovo(env, r[1])); }
  if ((r = p.match(/^\/api\/pedidos\/(OM[\w]{5,20})\/confirmar$/)) && m === 'POST') { await limitar(env, 'conf:' + ip(req), 30, 600, 'Muitas tentativas. Aguarde alguns minutos.'); const b = await corpo(req); return json(await confirmarPagamento(env, r[1], b.slug, b.transaction_nsu)); }
  if (p === '/api/leitor/cadastro' && m === 'POST') return leitorCadastro(req, env);
  if (p === '/api/leitor/login' && m === 'POST') return leitorLogin(req, env);
  if (p === '/api/leitor/sair' && m === 'POST') { const t = bearer(req); if (t) await env.DB.prepare('DELETE FROM sessoes_leitor WHERE token = ?').bind(await sha(t)).run(); return json({ ok: true }); }
  if (p === '/api/leitor/eu' && m === 'GET') { const l = await leitorDaSessao(req, env); return json({ leitor: l, livros: await livrosDoLeitor(env, l.email) }); }
  if (p === '/api/correios/estado' && m === 'GET') return json({ ok: true, ligado: correiosLigado(env) });
  if ((r = p.match(/^\/api\/correios\/cep\/(\d{8})$/)) && m === 'GET') { await limitar(env, 'cep:' + ip(req), 60, 600, 'Muitas consultas de CEP. Tente daqui a pouco.'); return json(await correiosCep(env, r[1])); }
  if (p === '/api/correios/frete' && m === 'POST') { await limitar(env, 'frete:' + ip(req), 40, 600, 'Muitas consultas de frete. Tente daqui a pouco.'); return correiosFrete(req, env); }
  if ((r = p.match(/^\/api\/correios\/rastro\/([A-Za-z]{2}\d{9}[A-Za-z]{2})$/)) && m === 'GET') { await limitar(env, 'rastro:' + ip(req), 30, 600, 'Muitas consultas de rastreio. Tente daqui a pouco.'); return json(await correiosRastro(env, r[1].toUpperCase())); }
  if (p === '/api/cartas' && m === 'POST') return novaCarta(req, env);
  if (p === '/api/avisos-estoque' && m === 'POST') return novoAvisoEstoque(req, env);
  if (p === '/api/senha/esqueci' && m === 'POST') return esqueciSenha(req, env);
  if (p === '/api/senha/redefinir' && m === 'POST') return redefinirSenha(req, env);
  if ((r = p.match(/^\/api\/senha\/token\/([a-f0-9]{64})$/)) && m === 'GET') return conferirTokenSenha(env, r[1]);

  if (p.startsWith('/api/me')) {
    const conta = await contaDaSessao(req, env);
    if (p === '/api/me' && m === 'GET') return json({ conta: privado(conta), cartas: await cartasDoAutor(env, conta) });
    if (p === '/api/me' && m === 'PUT') return salvarMinhaConta(req, env, conta);
    if (p === '/api/me/senha' && m === 'POST') return trocarSenha(req, env, conta);
    if ((r = p.match(/^\/api\/me\/cartas\/([\w-]+)$/)) && m === 'PUT') return marcarCarta(req, env, conta, r[1]);
  }

  if (p.startsWith('/api/admin/')) {
    exigirAdmin(req, env);
    if (p === '/api/admin/tudo' && m === 'GET') return adminTudo(env);
    if (p === '/api/admin/importar' && m === 'POST') return importar(req, env);
    if (p === '/api/admin/contas' && m === 'POST') return adminCriarConta(req, env);
    if ((r = p.match(/^\/api\/admin\/contas\/([\w-]+)\/senha$/)) && m === 'POST') return adminNovaSenha(req, env, r[1]);
    if ((r = p.match(/^\/api\/admin\/contas\/([\w-]+)$/))) {
      if (m === 'PUT') return adminSalvarConta(req, env, r[1]);
      if (m === 'DELETE') return adminExcluirConta(env, r[1]);
    }
    if ((r = p.match(/^\/api\/admin\/(pedidos|cartas)\/([\w-]+)$/))) {
      if (m === 'PUT' && r[1] === 'pedidos') { const b = await corpo(req); const d = b.item || {}; d.id = r[2];
        if (Array.isArray(d.valesGerados) && /pago|confirmad/i.test(String(d.status || ''))) {
          for (const cod of d.valesGerados) { const vv = await lerVale(env, cod); if (vv && vv.status === 'pendente') { vv.status = 'ativo'; await gravarVale(env, vv); } }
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
        if (atualPed && atualPed.repasse) d.repasse = atualPed.repasse; else delete d.repasse;
        if (!d.repasse && /pago|confirmad|enviad|entreg/i.test(String(d.status || ''))) { try { d.repasse = await calcularRepasse(env, d); } catch (e) { console.error('repasse', e); } }
        await env.DB.prepare('INSERT INTO pedidos (id, dados, criado) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET dados = excluded.dados').bind(r[2], JSON.stringify(d), agora()).run();
        return json({ ok: true, item: d });
      }
      if (m === 'PUT') { const b = await corpo(req); const d = b.item || {}; d.id = r[2]; await env.DB.prepare(`INSERT INTO ${r[1]} (id, dados, criado) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET dados = excluded.dados`).bind(r[2], JSON.stringify(d), agora()).run(); return json({ item: d }); }
      if (m === 'DELETE') { await env.DB.prepare(`DELETE FROM ${r[1]} WHERE id = ?`).bind(r[2]).run(); return json({ ok: true }); }
    }
    if (p === '/api/admin/vales' && m === 'GET') return adminListarVales(env);
    if (p === '/api/admin/vales' && m === 'POST') return adminCriarVale(req, env);
    if ((r = p.match(/^\/api\/admin\/vales\/([A-Z0-9-]{4,24})$/))) {
      if (m === 'PUT') return adminMudarVale(req, env, r[1]);
      if (m === 'DELETE') { await env.DB.prepare('DELETE FROM vales WHERE codigo = ?').bind(r[1]).run(); return json({ ok: true }); }
    }
    if ((r = p.match(/^\/api\/admin\/config\/([\w-]+)$/)) && m === 'PUT') return salvarConfig(req, env, r[1]);
    if (p === '/api/admin/correios/teste' && m === 'POST') return correiosTeste(env);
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
  const contas = rs.results.map((x) => vitrine(JSON.parse(x.dados)));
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
// Só o que pode aparecer no site para qualquer visitante
function vitrine(u) {
  const c = u.cadastro || {}, perfil = Object.assign({}, u.perfil || {});
  ['cpf', 'cnpj', 'email', 'rg', 'endereco', 'documento', 'documentos'].forEach((k) => delete perfil[k]);
  const autorOk = (u.tipo === 'autor' || u.tipo === 'ambos') && u.autorAprovado;
  return {
    id: u.id, nome: u.nome, tipo: u.tipo, status: u.status, autorAprovado: !!u.autorAprovado, slugAutor: u.slugAutor || '',
    whats: u.whats || '', desc: u.desc || '', perfil,
    cadastro: { businessName: c.businessName, authorName: c.authorName, city: c.city, uf: c.uf, categorias: c.categorias || [], bio: c.bio, providerType: c.providerType },
    servicos: (u.servicos || []).filter((s) => s && s.ativo !== false && !s.oculto),
    // A "amostra grátis" do site é só a sinopse: o arquivo de amostra (que às vezes é o livro inteiro) não sai para o público.
    livros: autorOk ? (u.livros || []).filter((l) => l && l.ativo !== false && !l.oculto).map((l) => { const c = Object.assign({}, l); delete c.amostra; return c; }) : []
  };
}
function privado(u) { const c = Object.assign({}, u); delete c.pwdHash; return c; }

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
  return json({ conta: await gravarConta(env, d) });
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
  if (temDigital && !p.leitorEmail && temInfinitePay(env)) throw new Falha('Entre ou crie sua conta de leitor para comprar e-books: é nela que o livro fica guardado.', 401);

  // Vale presente usado como pagamento: o servidor confere e abate, nunca confia no valor que veio da tela.
  if (p.vale && p.vale.codigo) {
    const usado = await abaterVale(env, String(p.vale.codigo).toUpperCase(), p.vale.valor, id);
    p.vale = usado > 0 ? { codigo: String(p.vale.codigo).toUpperCase(), valor: usado } : null;
  }

  // Frete dos Correios: o servidor refaz a cotação e grava o valor conferido, nunca só o que veio da tela.
  if (p.frete && p.frete.modo === 'correios' && p.entrega && correiosLigado(env)) {
    try {
      const r = await (await correiosFrete(new Request('https://x/', { method: 'POST', body: JSON.stringify({ cep: p.entrega.cep, itens: p.itens }) }), env)).json();
      const o = (r.opcoes || []).find((x) => x.ok && x.codigo === String(p.frete.codigo || ''));
      if (o) { p.frete.valorConferido = o.valor; p.frete.prazo = o.prazo; if (Math.abs(o.valor - Number(p.frete.valor || 0)) > 0.009) p.frete.divergente = true; }
    } catch (e) { p.frete.semConferencia = true; }
  }

  // Compra de vale presente: nasce pendente e só é liberado quando o pagamento for confirmado no painel.
  const compraDeVale = p.itens.filter((i) => i && i.tipo === 'vale');
  if (compraDeVale.length) {
    p.valesGerados = [];
    for (const i of compraDeVale) {
      const valor = Math.round((Number(i.preco) || 0) * 100) / 100;
      if (!(valor >= 10) || valor > 200) continue;   // o cliente so pode comprar vale de R$ 10 a R$ 200
      const txt = (x, n) => String(x == null ? '' : x).trim().slice(0, n);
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
      u.pedidos.push({ id: id + '-' + i.livroId, pedidoId: id, cliente: p.cliente.nome, contato: p.cliente.whats, item: qty + '× ' + i.titulo, valor: Number(i.preco || 0) * qty, status: 'novo', data: p.data, pagamento: p.pagamento, entrega: p.entrega });
      const l = (u.livros || []).find((x) => x.id === i.livroId);
      if (l && l.formato !== 'ebook' && typeof l.estoque === 'number') l.estoque = Math.max(0, l.estoque - qty);
    });
    await env.DB.prepare('UPDATE contas SET dados = ?, atualizado = ? WHERE id = ?').bind(JSON.stringify(u), agora(), autorId).run();
  }
  // Pagamento online: cria o link da InfinitePay com o total conferido no servidor.
  let checkoutUrl = '';
  if (temInfinitePay(env)) {
    try {
      const tot = await totalDoServidor(env, p);
      p.totalServidor = tot.total; if (tot.aviso) p.avisoTotal = tot.aviso;
      if (tot.ok && tot.total >= 1) {
        checkoutUrl = await criarLinkInfinitePay(env, p, tot.total);
        p.pagamentoOnline = { gateway: 'infinitepay', link: checkoutUrl, criado: agora() };
        await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), id).run();
      }
      else p.pagamentoErro = tot.ok ? 'Total abaixo de R$ 1,00: a InfinitePay não aceita valores menores.' : 'Não foi possível conferir o total do pedido.';
    } catch (e) { console.error('InfinitePay:', e && e.message || e); p.pagamentoErro = String(e && e.message || e).slice(0, 600); }
    if (p.pagamentoErro) { try { await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), id).run(); } catch (e) {} }
  }
  return json({ pedido: p, checkoutUrl }, 201);
}
// "Tentar pagar de novo": refaz o link da InfinitePay de um pedido que ainda não foi pago (tudo dentro do site).
async function pagarDeNovo(env, id) {
  if (!temInfinitePay(env)) return { ok: false, erro: 'O pagamento online ainda não está ligado.' };
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first();
  if (!row) return { ok: false, erro: 'Pedido não encontrado.' };
  const p = JSON.parse(row.dados);
  if (p.status !== 'aguardando_pagamento') return { ok: false, erro: 'Este pedido não está aguardando pagamento (situação: ' + p.status + ').' };
  if (p.pagamentoOnline && p.pagamentoOnline.link) return { ok: true, checkoutUrl: p.pagamentoOnline.link };
  try {
    if (p.frete && p.frete.modo === 'correios' && p.entrega && p.frete.valorConferido == null && correiosLigado(env)) {
      const r = await (await correiosFrete(new Request('https://x/', { method: 'POST', body: JSON.stringify({ cep: p.entrega.cep, itens: p.itens }) }), env)).json();
      const o = (r.opcoes || []).find((x) => x.ok && x.codigo === String(p.frete.codigo || ''));
      if (o) { p.frete.valorConferido = o.valor; p.frete.prazo = o.prazo; delete p.frete.semConferencia; }
    }
    const tot = await totalDoServidor(env, p);
    p.totalServidor = tot.total;
    if (!tot.ok) throw new Error(tot.aviso || 'Não foi possível conferir o total do pedido.');
    if (tot.total < 1) throw new Error('Total abaixo de R$ 1,00: a InfinitePay não aceita valores menores.');
    const link = await criarLinkInfinitePay(env, p, tot.total);
    p.pagamentoOnline = { gateway: 'infinitepay', link, criado: agora() }; delete p.pagamentoErro;
    await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), id).run();
    return { ok: true, checkoutUrl: link };
  } catch (e) {
    p.pagamentoErro = String(e && e.message || e).slice(0, 600);
    try { await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), id).run(); } catch (x) {}
    return { ok: false, erro: p.pagamentoErro };
  }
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
    vitrine(u).livros.forEach((l) => livros.push({ autor, livro: l }));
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
async function sitemap(env) {
  const base = siteLivros(env);
  const { autores, livros } = await catalogoPublico(env);
  const urls = [base + '/livros']
    .concat(livros.filter((x) => x.livro && x.livro.slug && x.livro.ativo !== false && !x.livro.oculto).map((x) => base + '/livros/' + x.livro.slug))
    .concat(autores.filter((a) => a.slug).map((a) => base + '/autores/' + a.slug));
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    urls.map((u) => '<url><loc>' + xmlEsc(u) + '</loc></url>').join('') + '</urlset>';
}
const HTML_HEADERS = { 'Content-Type': 'text/html; charset=utf-8' };
function paginaNaoEncontrada(base, o) {
  return new Response('<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>' + escHtml(o.titulo) + ' | Soluções Omega</title></head>' +
    '<body style="font-family:Arial,sans-serif;text-align:center;padding:60px 20px;color:#0b1f3a"><h1>' + escHtml(o.titulo) + '</h1><p>' + escHtml(o.texto) + '</p><p><a href="' + base + '/livros">Ver todos os livros</a></p></body></html>', { status: 404, headers: HTML_HEADERS });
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
    imagem: imagemPublica(l.capa, base), dados: { tipo: 'livro', slug: l.slug }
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
async function rotaSeo(req, env, url) {
  const p = url.pathname.replace(/\/+$/, '');
  const pagina = /^\/(livros|autores)\/([a-z0-9-]+)$/.exec(p);
  const xml = ['/feed-meta.xml', '/catalogo-meta.xml', '/sitemap.xml', '/robots.txt'].includes(p);
  if (!pagina && !xml) return null;
  if (!env.DB) return null;
  await garantirSchema(env);
  if (p === '/catalogo-meta.xml') return Response.redirect(siteLivros(env) + '/feed-meta.xml', 301);
  if (p === '/feed-meta.xml') return new Response(await feedMeta(env), { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
  if (p === '/sitemap.xml') return new Response(await sitemap(env), { headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
  if (p === '/robots.txt') return new Response('User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ' + siteLivros(env) + '/sitemap.xml\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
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
function exigirAdmin(req, env) {
  if (!env.ADMIN_KEY) throw new Falha('Defina o segredo ADMIN_KEY no Worker para usar o Painel ADM.', 503);
  const k = bearer(req) || '';
  if (!igual(k, env.ADMIN_KEY)) throw new Falha('Chave do administrador inválida.', 401);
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

async function adminTudo(env) {
  const [c, p, ca] = await env.DB.batch([
    env.DB.prepare('SELECT dados FROM contas ORDER BY criado'),
    env.DB.prepare('SELECT dados FROM pedidos ORDER BY criado'),
    env.DB.prepare('SELECT dados FROM cartas ORDER BY criado')
  ]);
  const pa = (r) => r.results.map((x) => JSON.parse(x.dados));
  const vl = await env.DB.prepare('SELECT dados FROM vales ORDER BY criado DESC LIMIT 500').all();
  return json({ contas: pa(c).map(privado), pedidos: pa(p), cartas: pa(ca), vales: pa(vl), banners: await banners(env), ocultos: await ocultos(env), catalogo: await catalogoSalvo(env) });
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
  const salvo = await gravarConta(env, d);
  // Aviso de aprovação: só quando a conta passa a ativa agora (não repete a cada salvamento)
  if (atual.status !== 'ativo' && salvo.status === 'ativo') { try { await emailContaAprovada(env, salvo); } catch (e) { console.error('aprovacao', e); } }
  return json({ conta: salvo });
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
    const ehAdm = !!env.ADMIN_KEY && igual(bearer(req) || '', env.ADMIN_KEY);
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
  if (env.ADMIN_KEY && igual(bearer(req) || '', env.ADMIN_KEY)) return { id: 'admin', adm: true };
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
    const ehAdm = !!env.ADMIN_KEY && igual(bearer(req) || '', env.ADMIN_KEY);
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
  correiosToken = { token: d.token, expira: exp };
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
  const origemPadrao = soNum(env.CORREIOS_CEP_ORIGEM);
  const fis = (Array.isArray(itens) ? itens : []).filter((i) => i && i.tipo !== 'vale' && i.formato !== 'ebook' && i.formato !== 'audio').slice(0, 50);
  if (!fis.length) fis.push({ qty: Math.min(50, Math.max(1, parseInt(qtdAvulsa, 10) || 1)) });
  const contas = {}, grupos = {};
  for (const i of fis) {
    const qtd = Math.max(1, Math.min(50, parseInt(i.qty, 10) || 1));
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
async function correiosFrete(req, env) {
  if (!correiosLigado(env)) return json({ ok: false, ligado: false, opcoes: [] });
  const b = await corpo(req);
  const cep = soNum(b.cep);
  if (cep.length !== 8) throw new Falha('CEP com 8 números.');
  const pacotes = await correiosPacotes(env, b.itens, b.quantidade);
  if (pacotes.some((x) => x.origem.length !== 8)) return json({ ok: false, ligado: true, cep, opcoes: [], erro: 'CEP de origem não configurado.' });
  if (pacotes.some((x) => x.peso > 30000)) return json({ ok: false, ligado: true, cep, opcoes: [], erro: 'O pedido passa de 30 kg por pacote. Divida em dois pedidos.' });
  const extra = (env.CORREIOS_CONTRATO ? '&nuContrato=' + soNum(env.CORREIOS_CONTRATO) + (env.CORREIOS_DR ? '&nuDR=' + soNum(env.CORREIOS_DR) : '') : '');
  const opcoes = await Promise.all(correiosServicos(env).map(async (s) => {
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
    data: e.dtHrCriado || '', descricao: e.descricao || '', detalhe: e.detalhe || '',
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
    const qtd = Math.max(1, Math.min(50, parseInt(i.qty, 10) || 1));
    if (i.tipo === 'vale') { const v = Math.round((Number(i.preco) || 0) * 100) / 100; if (!(v >= 10 && v <= 200)) return { ok: false, aviso: 'Vale presente fora do limite.' }; soma += v * qtd; continue; }
    if (!i.autorId || !i.livroId) return { ok: false, aviso: 'Livro de exemplo não pode ser pago online.' };
    if (!contas[i.autorId]) { const row = await env.DB.prepare('SELECT dados FROM contas WHERE id = ?').bind(i.autorId).first(); contas[i.autorId] = row ? JSON.parse(row.dados) : {}; }
    const l = (contas[i.autorId].livros || []).find((x) => x.id === i.livroId);
    if (!l) return { ok: false, aviso: 'Livro não encontrado: ' + (i.titulo || i.livroId) };
    const fmt = i.formato || l.formato || 'fisico';
    // Estoque zero é esgotado: o servidor não aceita venda de livro físico sem estoque suficiente.
    if (fmt === 'fisico' && typeof l.estoque === 'number' && (l.estoque <= 0 || qtd > l.estoque)) return { ok: false, aviso: 'Sem estoque suficiente: ' + (l.titulo || i.titulo) + (l.estoque > 0 ? ' (restam ' + l.estoque + ')' : ' (esgotado)') };
    const pr = l.formatos && l.formatos[fmt] && Number(l.formatos[fmt].preco) > 0 ? Number(l.formatos[fmt].preco) : Number(l.preco) || 0;
    soma += pr * qtd;
    if (fmt !== 'ebook' && fmt !== 'audio') fisico += pr * qtd;
  }
  let frete = 0;
  if (p.frete && p.entrega !== undefined && fisico > 0) {
    const cfg = await env.DB.prepare("SELECT dados FROM config WHERE chave = 'ocultos'").first();
    const lista = cfg ? JSON.parse(cfg.dados) : [];
    const modo = p.frete.modo;
    if (modo === 'combinar') return { ok: false, aviso: 'Frete a combinar: pagamento pelo WhatsApp.' };
    if (modo === 'correios') { if (p.frete.valorConferido == null) return { ok: false, aviso: 'Frete dos Correios sem conferência.' }; frete = Number(p.frete.valorConferido); }
    else if (modo === 'fixo') frete = parseFloat(cfgDe(lista, 'fixo')) || 0;
    else if (modo === 'gratis') { const min = parseFloat(cfgDe(lista, 'gratis')) || 0; if (cfgDe(lista, 'gratis') === null || fisico < min) return { ok: false, aviso: 'Frete grátis não se aplica.' }; }
    else if (modo === 'retirada') { if (cfgDe(lista, 'retirada') === null) return { ok: false, aviso: 'Retirada desativada.' }; }
  }
  const vale = p.vale && p.vale.valor ? Number(p.vale.valor) : 0;   // já conferido e abatido pelo servidor
  const total = Math.max(0, Math.round((soma + frete - vale) * 100) / 100);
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
async function confirmarPagamento(env, id, slug, transacao, aviso) {
  const row = await env.DB.prepare('SELECT dados FROM pedidos WHERE id = ?').bind(id).first();
  if (!row) return { ok: false, erro: 'Pedido não encontrado.' };
  const p = JSON.parse(row.dados);
  const resumo = () => ({ ok: true, pago: /pago|enviado|entregue/.test(p.status), status: p.status, livros: (p.leituras || []).map((x) => ({ codigo: x.codigo, titulo: x.titulo, formato: x.formato })), email: !!p.emailEnviado });
  if (/pago|enviado|entregue/.test(p.status)) return resumo();
  if (!temInfinitePay(env) || !slug || !transacao) return resumo();
  const res = await fetch('https://api.checkout.infinitepay.io/payment_check', {
    method: 'POST', headers: ipHeaders(env),
    body: JSON.stringify({ handle: ipChave(env) ? undefined : (ipHandle(env) || undefined), order_nsu: id, transaction_nsu: String(transacao), slug: String(slug) })
  });
  const d = await res.json().catch(() => ({}));
  if (!(d && d.success && d.paid)) return resumo();
  const esperado = Math.round(Number(p.totalServidor || 0) * 100);
  if (esperado && Number(d.amount) < esperado) { p.pagamentoErro = 'Valor pago menor que o pedido (' + d.amount + ' < ' + esperado + ').'; await env.DB.prepare('UPDATE pedidos SET dados = ? WHERE id = ?').bind(JSON.stringify(p), id).run(); return resumo(); }
  p.status = 'pago'; p.pagoEm = agora();
  p.pagamentoOnline = Object.assign({}, p.pagamentoOnline || {}, { pago: true, valor: (Number(d.paid_amount || d.amount) || 0) / 100, metodo: d.capture_method || '', parcelas: d.installments || 1, transacao: String(transacao), slug: String(slug), recibo: (aviso && aviso.receipt_url) || '' });
  if (Array.isArray(p.valesGerados)) for (const cod of p.valesGerados) { const vv = await lerVale(env, cod); if (vv && vv.status === 'pendente') { vv.status = 'ativo'; await gravarVale(env, vv); } }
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
  return resumo();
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
// como desconto fica por conta do marketplace (o autor recebe pelo preço do livro).
async function calcularRepasse(env, p, regraDada) {
  const regra = regraDada || await regraRepasse(env);
  const metodo = String((p.pagamentoOnline && p.pagamentoOnline.metodo) || '').toLowerCase();
  const taxaPct = /pix/.test(metodo) ? regra.taxaPix : (/cred|card|cart/.test(metodo) ? regra.taxaCartao : regra.taxaPix);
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
    a.bruto += pr * qtd; if (fmt !== 'ebook' && fmt !== 'audio') { a.fisico += pr * qtd; fisicoTotal += pr * qtd; }
    a.itens.push({ titulo: texto(i.titulo || l.titulo, 120), formato: fmt, qtd, preco: centavos(pr) });
  }
  const frete = p.frete ? Number(p.frete.valorConferido != null ? p.frete.valorConferido : p.frete.valor) || 0 : 0;
  const saida = {};
  for (const id of Object.keys(autores)) {
    const a = autores[id], u = contas[id] || {};
    const pct = u.repasse && u.repasse.comissao != null && u.repasse.comissao !== '' ? numFaixa(u.repasse.comissao, 0, 100, regra.comissao) : regra.comissao;
    const bruto = centavos(a.bruto);
    const comissao = centavos(bruto * pct / 100);
    const freteAutor = regra.freteFica === 'autor' && fisicoTotal > 0 ? centavos(frete * a.fisico / fisicoTotal) : 0;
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
    '<br><span style="font-size:12px;color:#666">Chave de leitura: ' + escHtml(l.codigo) + '</span></td></tr>').join('');
  const html = '<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#0b1f3a">' +
    '<h2 style="margin:0 0 8px">Pagamento confirmado! 📚</h2><p>Olá' + (nome ? ', ' + escHtml(nome) : '') + '! Recebemos o pagamento do pedido <strong>' + escHtml(p.id) + '</strong>. Seus livros já estão liberados:</p>' +
    '<table style="width:100%;border-collapse:collapse">' + lista + '</table>' +
    '<p style="margin-top:18px">Eles também ficam guardados na sua conta: entre em <a href="' + site + '/livros.html?meus=1">Meus livros</a> com o e-mail <strong>' + escHtml(para) + '</strong> e a senha que você criou na compra.</p>' +
    '<p style="font-size:12px;color:#888">Soluções Omega Livros · Dúvidas? Responda este e-mail.</p></div>';
  return enviarEmail(env, para, 'Seus livros do pedido ' + p.id + ' estão liberados', html);
}
