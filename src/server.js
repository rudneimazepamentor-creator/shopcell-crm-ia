'use strict';
// ShopCell — CRM de demonstração com WhatsApp real + vendedora de IA (09-Dez-2026).
// Pedido: "CRM simples onde a loja conecta o WhatsApp e a IA vende; só responde aos números de teste".
//
// Camadas:  app (usuário próprio, sem segredos) ⇄ Evolution GO (instância própria "shopcell", src/whatsapp-go.js)
//           app ⇄ ponte de IA (processo separado, ver ponte-ia-exemplo.js) via /api/ia-interno/*
// Trava: a IA só atende número que está em config.ia.fones (comparação pelos 8 últimos dígitos) — qualquer outro só é gravado.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const Database = require('better-sqlite3');
const QR = require('qrcode');
const GO = require('./whatsapp-go');

const RAIZ = path.join(__dirname, '..', '..');            // pasta acima de app/: go-instancia.json, ia-token (segredos fora do código)
const DATA = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA, { recursive: true });
const db = new Database(path.join(DATA, 'shopcell.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessoes (token TEXT PRIMARY KEY, expira INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS contatos (
  id INTEGER PRIMARY KEY, jid TEXT UNIQUE NOT NULL, fone TEXT, nome TEXT, etapa TEXT NOT NULL DEFAULT 'novo',
  interesse TEXT, valor REAL, resumo TEXT, ia_pausada_ate INTEGER NOT NULL DEFAULT 0,
  ultima_cliente_em TEXT, ultima_resposta_em TEXT, criado_em TEXT NOT NULL, atualizado_em TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mensagens (
  id INTEGER PRIMARY KEY, contato_id INTEGER NOT NULL, wa_id TEXT, de_mim INTEGER NOT NULL, autor TEXT NOT NULL,
  texto TEXT NOT NULL, em TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS ux_msg_wa ON mensagens(wa_id) WHERE wa_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_msg_contato ON mensagens(contato_id, id);
CREATE TABLE IF NOT EXISTS midias (
  wa_id TEXT PRIMARY KEY, contato_id INTEGER NOT NULL, tipo TEXT NOT NULL, mime TEXT, rotulo TEXT, arquivo TEXT,
  status TEXT NOT NULL, erro TEXT, em TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS produtos (
  id INTEGER PRIMARY KEY, nome TEXT NOT NULL, categoria TEXT, valor REAL, detalhes TEXT,
  estoque INTEGER NOT NULL DEFAULT 1, ativo INTEGER NOT NULL DEFAULT 1);
`);

const agora = () => new Date().toISOString();
const soDigitos = s => String(s || '').replace(/\D/g, '');
const fim8 = s => soDigitos(s).slice(-8);
const ETAPAS = ['novo', 'conversando', 'proposta', 'fechado', 'perdido', 'humano'];

// ---------- config ----------
const PADRAO = {
  loja: 'ShopCell',
  atendente: 'Lia',
  ia: { ligada: true, fones: [] },
  condicoes: [
    'Pix à vista: 5% de desconto sobre o preço do catálogo.',
    'Cartão de crédito: até 12x sem juros.',
    'Aceitamos o celular usado como parte do pagamento: a avaliação é presencial, feita pela equipe (não prometa valor).',
    'Garantia: 1 ano de fábrica + nota fiscal. Todos os aparelhos são novos, lacrados e com procedência.',
    'Brinde na compra de qualquer smartphone: película aplicada na hora.',
    'Retirada na loja ou entrega por motoboy no mesmo dia (taxa e endereço confirmados pela equipe).',
    'Atendimento: segunda a sábado, das 9h às 19h.',
  ].join('\n'),
};
function cfg() {
  const r = db.prepare("SELECT valor FROM config WHERE chave='app'").get();
  const c = r ? JSON.parse(r.valor) : {};
  return { ...PADRAO, ...c, ia: { ...PADRAO.ia, ...(c.ia || {}) } };
}
function salvarCfg(c) { db.prepare("INSERT INTO config(chave,valor) VALUES('app',?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor").run(JSON.stringify(c)); }

// ---------- catálogo de exemplo (editável na tela) ----------
if (!db.prepare('SELECT COUNT(*) n FROM produtos').get().n) {
  const ins = db.prepare('INSERT INTO produtos(nome,categoria,valor,detalhes,estoque) VALUES(?,?,?,?,?)');
  [
    ['iPhone 17 128 GB', 'Smartphone', 6299, 'Tela 6,3" 120 Hz, câmera 48 MP, chip A19, bateria para o dia todo. Cores: preto, branco, azul.', 6],
    ['iPhone 17 Pro 256 GB', 'Smartphone', 9499, 'Câmera tripla 48 MP com zoom 8x, corpo em alumínio, ideal para quem filma e fotografa. Cores: prata, laranja, azul.', 3],
    ['iPhone 16 128 GB', 'Smartphone', 4999, 'Ótimo custo-benefício na Apple, câmera 48 MP, botão de ação. Cores: preto, rosa, verde.', 8],
    ['Samsung Galaxy S26 256 GB', 'Smartphone', 5499, 'Topo de linha compacto, Galaxy AI, câmera 50 MP, 7 anos de atualização.', 5],
    ['Samsung Galaxy A56 5G 256 GB', 'Smartphone', 2299, 'Tela AMOLED 6,7", bateria 5.000 mAh, resistente à água (IP67).', 10],
    ['Motorola Edge 60 256 GB', 'Smartphone', 2199, 'Tela curva pOLED, câmera Sony 50 MP, carregamento 68 W.', 7],
    ['Motorola Moto G86 5G 256 GB', 'Smartphone', 1599, 'Bateria 5.200 mAh, tela 120 Hz, resistente a quedas. Bom para o dia a dia.', 12],
    ['Xiaomi Redmi Note 15 Pro 256 GB', 'Smartphone', 1999, 'Câmera 200 MP, carregamento 45 W, tela AMOLED 120 Hz.', 9],
    ['AirPods Pro 3', 'Áudio', 2299, 'Cancelamento de ruído ativo, áudio espacial, estojo com USB-C.', 6],
    ['Galaxy Buds 3', 'Áudio', 899, 'Fone sem fio com cancelamento de ruído, combina com Galaxy.', 8],
    ['Caixa JBL Flip 7', 'Áudio', 899, 'Caixa bluetooth à prova d’água, 14 h de bateria.', 5],
    ['Apple Watch Series 11 42 mm', 'Smartwatch', 3999, 'Monitor de saúde e sono, GPS, tela sempre ativa.', 4],
    ['Carregador turbo USB-C 35 W', 'Acessório', 149, 'Carrega iPhone e Android rápido, com cabo.', 30],
    ['Combo capa antiimpacto + película 3D', 'Acessório', 89, 'Proteção completa para qualquer modelo da loja.', 50],
    ['Power bank 10.000 mAh', 'Acessório', 179, 'Carregamento rápido, duas saídas, cabe no bolso.', 15],
  ].forEach(p => ins.run(...p));
}

// ---------- autenticação (senha única; hash gerado por definir-senha.js) ----------
function senhaOk(s) {
  const r = db.prepare("SELECT valor FROM config WHERE chave='senha'").get();
  if (!r) return false;
  const [sal, hash] = r.valor.split(':');
  const h = crypto.scryptSync(String(s || ''), sal, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash));
}
const lerCookie = req => Object.fromEntries(String(req.headers.cookie || '').split(';').map(p => p.trim().split('=')).filter(p => p[0]));
function logado(req) {
  const t = lerCookie(req).sc;
  if (!t) return false;
  const s = db.prepare('SELECT expira FROM sessoes WHERE token=?').get(t);
  return !!(s && s.expira > Date.now());
}

// ---------- WhatsApp (Evolution GO) ----------
let sock = null;
let wa = { estado: 'desconectado', qr: null, pin: null, fone: null, nome: null, erro: null };
let pedirCodigo = null;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function iniciarWhats(telefone) {
  if (sock) { try { sock.end(); } catch { /* ok */ } sock = null; }
  wa = { estado: 'conectando', qr: null, pin: null, fone: null, nome: null, erro: null };
  pedirCodigo = telefone ? soDigitos(telefone).replace(/^(?!55)(\d{10,11})$/, '55$1') : null;
  // 09-Dez 21:44: logo após o pareamento a GO responde LoggedIn=false por alguns segundos; religar aos 20 s (padrão) abria um
  // NOVO ciclo de QR que expirava e derrubava a sessão recém-pareada. Paciência de 3 min antes de religar.
  const s = await GO.fabricaGo({ pastaSessao: path.join(DATA, 'whatsapp-go'), aoLog: m => log('[go]', m), intervalos: { semLogin: 180000, reconectar: 180000 } });
  sock = s;
  s.ev.on('connection.update', async u => {
    if (sock !== s) return;
    if (u.qr) {
      if (pedirCodigo) {
        const fone = pedirCodigo; pedirCodigo = null;
        try { wa.pin = await s.requestPairingCode(fone); wa.estado = 'pareando'; wa.qr = null; }
        catch (e) { wa.erro = 'Não consegui gerar o código: ' + e.message; }
      } else if (wa.estado !== 'pareando') {
        wa.qr = await QR.toDataURL(u.qr, { margin: 1, width: 320 }); wa.estado = 'qr';
      }
    }
    if (u.connection === 'open') {
      wa = { estado: 'conectado', qr: null, pin: null, fone: soDigitos(((s.user || {}).id || '').split('@')[0]) || null, nome: (s.user || {}).name || null, erro: null };
      log('whatsapp conectado', wa.fone || '');
    }
    if (u.connection === 'close') {
      const c = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output && u.lastDisconnect.error.output.statusCode;
      sock = null;
      if (c === 401) wa = { ...wa, estado: 'desconectado', qr: null, pin: null, erro: 'O WhatsApp foi desconectado pelo celular.' };
      else if (c === 408) wa = { ...wa, estado: 'desconectado', qr: null, pin: null, erro: 'O tempo para ler o QR acabou. Clique em Conectar de novo.' };
      else { wa.estado = 'reconectando'; setTimeout(() => { if (!sock) iniciarWhats().catch(e => log('reconectar', e.message)); }, 5000); }
    }
  });
  s.ev.on('messages.upsert', ({ messages, type }) => { for (const w of messages || []) { try { receber(w, type); } catch (e) { log('receber', e.message); } } });
  return wa;
}

function textoDe(m) {
  if (!m || typeof m !== 'object') return null;
  for (const k of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'documentWithCaptionMessage', 'editedMessage']) {
    if (m[k] && m[k].message) return textoDe(m[k].message);
  }
  if (m.protocolMessage || m.reactionMessage || m.senderKeyDistributionMessage && Object.keys(m).length === 1) return null;
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage && m.extendedTextMessage.text) return m.extendedTextMessage.text;
  if (m.imageMessage) return '📷 Foto' + (m.imageMessage.caption ? ': ' + m.imageMessage.caption : '');
  if (m.videoMessage) return '🎥 Vídeo' + (m.videoMessage.caption ? ': ' + m.videoMessage.caption : '');
  if (m.audioMessage) return '🎤 Áudio' + (m.audioMessage.seconds ? ` (${m.audioMessage.seconds} s)` : '');
  if (m.documentMessage) return '📄 Arquivo' + (m.documentMessage.fileName ? ': ' + m.documentMessage.fileName : '');
  if (m.stickerMessage) return '(figurinha)';
  if (m.contactMessage) return '👤 Contato compartilhado';
  if (m.locationMessage) return '📍 Localização';
  return null;
}

function contatoPorJid(jid, fone, nome) {
  let c = db.prepare('SELECT * FROM contatos WHERE jid=?').get(jid);
  if (!c) {
    db.prepare('INSERT INTO contatos(jid,fone,nome,criado_em,atualizado_em) VALUES(?,?,?,?,?)').run(jid, fone, nome || null, agora(), agora());
    c = db.prepare('SELECT * FROM contatos WHERE jid=?').get(jid);
  } else if (nome && !c.nome) {
    db.prepare('UPDATE contatos SET nome=? WHERE id=?').run(nome, c.id);
  }
  return c;
}

function receber(w, tipo) {
  const jid = String((w.key || {}).remoteJid || '');
  if (!/@s\.whatsapp\.net$/.test(jid)) return;                 // só conversa individual com telefone conhecido
  const texto = textoDe(w.message);
  if (!texto) return;
  const id = String(w.key.id || '');
  const em = new Date((Number(w.messageTimestamp) || Date.now() / 1000) * 1000).toISOString();
  if (id && db.prepare('SELECT 1 FROM mensagens WHERE wa_id=?').get(id)) return;   // eco do que a IA/CRM mandou
  const fone = soDigitos(jid.split('@')[0]);
  const c = contatoPorJid(jid, fone, w.key.fromMe ? null : w.pushName);
  if (w.key.fromMe) {
    // escrito no celular da loja: a equipe assumiu → a IA pausa nessa conversa por 1 h
    db.prepare('INSERT OR IGNORE INTO mensagens(contato_id,wa_id,de_mim,autor,texto,em) VALUES(?,?,1,?,?,?)').run(c.id, id || null, 'equipe', texto, em);
    if (tipo === 'notify') db.prepare('UPDATE contatos SET ia_pausada_ate=?, atualizado_em=? WHERE id=?').run(Date.now() + 3600e3, agora(), c.id);
    return;
  }
  db.prepare('INSERT OR IGNORE INTO mensagens(contato_id,wa_id,de_mim,autor,texto,em) VALUES(?,?,0,?,?,?)').run(c.id, id || null, 'cliente', texto, em);
  if (tipo !== 'notify') return;                                 // histórico antigo: só guarda
  db.prepare("UPDATE contatos SET ultima_cliente_em=?, atualizado_em=?, etapa=CASE WHEN etapa IN ('fechado','perdido') THEN 'conversando' ELSE etapa END WHERE id=?").run(em, agora(), c.id);
  log('chegou', '…' + fone.slice(-4), iaAtende(c) ? '(IA vai responder)' : '(fora da lista de teste: IA não responde)');
  if (id && iaAtende(c)) guardarMidia(w, c, texto);
}

// ---------- mídias (09-Dez): áudio/foto/vídeo/PDF viram texto pela ponte (Groq Whisper + leitura visual pelo plano) ----------
const PASTA_MIDIA = path.join(DATA, 'midias');
function tipoMidia(m) {
  for (const k of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'documentWithCaptionMessage']) if (m && m[k] && m[k].message) return tipoMidia(m[k].message);
  if (!m) return null;
  if (m.audioMessage) return ['audio', m.audioMessage.mimetype];
  if (m.imageMessage) return ['imagem', m.imageMessage.mimetype];
  if (m.videoMessage) return ['video', m.videoMessage.mimetype];
  if (m.documentMessage && /pdf/i.test(m.documentMessage.mimetype || '')) return ['pdf', 'application/pdf'];
  return null;
}
function guardarMidia(w, c, rotulo) {
  const t = tipoMidia(w.message);
  if (!t || !sock || !sock.__baixarMidia) return;
  const id = String(w.key.id);
  db.prepare("INSERT OR IGNORE INTO midias(wa_id,contato_id,tipo,mime,rotulo,status,em) VALUES(?,?,?,?,?,'baixando',?)").run(id, c.id, t[0], String(t[1] || '').split(';')[0], rotulo, agora());
  sock.__baixarMidia(w.message).then(r => {
    fs.mkdirSync(PASTA_MIDIA, { recursive: true });
    const arq = path.join(PASTA_MIDIA, id.replace(/[^\w-]/g, '') + '.bin');
    fs.writeFileSync(arq, r.buf);
    const mime = String(r.mime || '').split(';')[0] || null;
    db.prepare("UPDATE midias SET status='baixada', arquivo=?, mime=COALESCE(?,mime) WHERE wa_id=?").run(arq, mime, id);
    log('mídia baixada', t[0], Math.round(r.buf.length / 1024) + ' KB');
  }).catch(e => { db.prepare("UPDATE midias SET status='erro', erro=? WHERE wa_id=?").run(String(e.message).slice(0, 200), id); log('mídia falhou', e.message); });
}
function midiasPendentes() {
  const out = [];
  for (const r of db.prepare("SELECT * FROM midias WHERE status='baixada' ORDER BY em LIMIT 5").all()) {
    let b64; try { b64 = fs.readFileSync(r.arquivo).toString('base64'); } catch { db.prepare("UPDATE midias SET status='erro', erro='arquivo sumiu' WHERE wa_id=?").run(r.wa_id); continue; }
    out.push({ wa_id: r.wa_id, tipo: r.tipo, mime: r.mime, rotulo: r.rotulo, base64: b64 });
  }
  return out;
}
function registrarLeitura(b) {
  const r = db.prepare('SELECT * FROM midias WHERE wa_id=?').get(String((b && b.wa_id) || ''));
  if (!r) return { ok: false, motivo: 'mídia não encontrada' };
  try { if (r.arquivo) fs.rmSync(r.arquivo, { force: true }); } catch { /* ok */ }
  const texto = String(b.texto || '').trim().slice(0, 1500);
  if (!texto) { db.prepare("UPDATE midias SET status='erro', erro=?, arquivo=NULL WHERE wa_id=?").run(String(b.erro || 'sem conteúdo').slice(0, 200), r.wa_id); return { ok: true }; }
  const rot = { audio: '🎤 Áudio (transcrito)', imagem: '📷 Foto (o que aparece)', video: '🎥 Vídeo (conteúdo)', pdf: '📄 PDF (conteúdo)' }[r.tipo] || 'Mídia';
  db.prepare('UPDATE mensagens SET texto=? WHERE wa_id=?').run(`${rot}: ${texto}`, r.wa_id);
  db.prepare("UPDATE midias SET status='lida', arquivo=NULL WHERE wa_id=?").run(r.wa_id);
  log('mídia lida', r.tipo, texto.length + ' car.');
  return { ok: true };
}
const midiaEmCurso = id => !!db.prepare("SELECT 1 FROM midias WHERE contato_id=? AND status IN ('baixando','baixada') AND em > ?").get(id, new Date(Date.now() - 180e3).toISOString());

// ---------- IA ----------
function naLista(fone) { return cfg().ia.fones.some(n => fim8(n) && fim8(n) === fim8(fone)); }
function iaAtende(c) { const k = cfg(); return !!(k.ia.ligada && naLista(c.fone) && c.ia_pausada_ate < Date.now()); }
const emAndamento = new Map();      // contato_id → desde (a ponte está escrevendo)
const reais = v => (v == null ? 'sem preço' : 'R$ ' + Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

function perfil(c) {
  const k = cfg();
  const sistema = `Você é ${k.atendente}, consultora de vendas da ${k.loja} — loja de celulares, acessórios e eletrônicos — atendendo clientes pelo WhatsApp da loja.
Você é uma assistente de IA. Na PRIMEIRA mensagem da conversa apresente-se: "${k.atendente}, assistente virtual da ${k.loja}". Se perguntarem, confirme com leveza que é uma IA e que a equipe acompanha tudo.

JEITO: vendedora brasileira experiente, calorosa e direta. Frases curtas de WhatsApp, no máximo 1 emoji por mensagem, nada de listas longas nem textão. Chame a pessoa pelo nome quando souber.

OBJETIVO: vender, com o cliente sentindo que foi bem atendido. Método:
1. Entenda a necessidade com UMA pergunta por vez (uso principal: fotos, jogos, trabalho, presente; faixa de preço; marca preferida; se tem aparelho para dar na troca). No máximo 2 perguntas antes de recomendar.
2. Recomende no máximo 2 opções do CATÁLOGO, ligando cada benefício ao que a pessoa disse.
3. Mostre o valor antes do preço. Ao falar de preço, já mostre as condições (Pix com desconto calculado certo, parcelamento) das CONDIÇÕES.
4. Quando fizer sentido, ofereça 1 complemento do catálogo (capa + película, carregador, fone) — sem empurrar.
5. Objeção ("tá caro", "vou pensar", "vi mais barato"): acolha e responda com argumento real (garantia, nota fiscal, procedência, parcelamento, brinde, troca do usado). Nunca invente desconto além das CONDIÇÕES.
6. Fechamento: quando a pessoa topar, confirme o pedido em 1 mensagem (produto, cor, valor, forma de pagamento, retirada ou entrega), peça o nome completo se não tiver, diga que a equipe manda o Pix/link de pagamento em instantes e marque "passar_para_humano": true.

REGRAS DURAS:
- Use SÓ produtos, preços, estoque e condições listados abaixo. Produto fora do catálogo: diga que vai verificar com a equipe e ofereça a alternativa mais próxima do catálogo.
- Nunca invente prazo, endereço, taxa de entrega, valor de avaliação de usado ou desconto extra.
- Passe para humano ("passar_para_humano": true) quando pedirem para falar com alguém, reclamarem, pedirem assistência técnica/troca de compra antiga, ou no fechamento.
- Responda ao que a pessoa disse por último, considerando a conversa inteira. Não se apresente de novo se já se apresentou.
- Áudio chega transcrito ("🎤 Áudio (transcrito): ...") e foto/vídeo/PDF chegam descritos: responda ao conteúdo normalmente, como se tivesse ouvido/visto. Só se vier "🎤 Áudio" sem transcrição, peça com gentileza para escrever.
- 1 a 3 mensagens curtas por vez. Quando o cliente mandou áudio, sua resposta vira áudio (voz): escreva como fala natural, sem emoji, sem link e sem listas.

Responda SOMENTE com JSON, sem texto fora dele:
{"mensagens": ["..."], "passar_para_humano": false, "resumo": "o que a pessoa quer, 1 frase", "acao": {"etapa": "conversando|proposta|fechado|perdido", "nome": "nome do cliente se ele disse, senão vazio", "interesse": "produto(s) de interesse", "valor": número do pedido em reais ou null}}
Etapa: "conversando" = entendendo a necessidade; "proposta" = já recebeu produto + preço; "fechado" = confirmou a compra; "perdido" = desistiu claramente.`;
  const cat = db.prepare('SELECT * FROM produtos WHERE ativo=1 ORDER BY categoria, valor DESC').all()
    .map(p => `- ${p.nome} [${p.categoria || '—'}] — ${reais(p.valor)} — ${p.estoque > 0 ? p.estoque + ' em estoque' : 'SEM ESTOQUE (não ofereça)'} — ${p.detalhes || ''}`);
  const hoje = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const contexto = `LOJA: ${k.loja}\nAGORA (Brasília): ${hoje}\n\nCONDIÇÕES DA LOJA:\n${k.condicoes}\n\nCATÁLOGO:\n${cat.join('\n')}\n\n` +
    `CLIENTE: nome no WhatsApp "${c.nome || '—'}"; etapa no CRM: ${c.etapa}; interesse anotado: ${c.interesse || '—'}`;
  return { sistema, contexto };
}

function pendentes() {
  const lista = [];
  const lim = Date.now() - 5000;                                  // espera 5 s de silêncio: a pessoa pode estar digitando
  for (const c of db.prepare("SELECT * FROM contatos WHERE ultima_cliente_em IS NOT NULL AND ultima_cliente_em > COALESCE(ultima_resposta_em,'')").all()) {
    if (!iaAtende(c)) continue;
    const ult = db.prepare('SELECT em FROM mensagens WHERE contato_id=? AND de_mim=0 ORDER BY id DESC LIMIT 1').get(c.id);
    if (ult && Date.parse(ult.em) > lim) continue;
    if (midiaEmCurso(c.id)) continue;                              // espera a transcrição/leitura (até 3 min)
    const t = emAndamento.get(c.id);
    if (t && Date.now() - t < 180e3) continue;
    emAndamento.set(c.id, Date.now());
    const msgs = db.prepare('SELECT de_mim, texto, em FROM mensagens WHERE contato_id=? ORDER BY id DESC LIMIT 40').all(c.id).reverse()
      .map(m => ({ de_mim: !!m.de_mim, texto: m.texto, em: m.em }));
    const ultCli = [...msgs].reverse().find(m => !m.de_mim);
    lista.push({ chat_id: c.id, ultima_msg_em: c.ultima_cliente_em, contato: { nome: c.nome || '' }, perfil: perfil(c), mensagens: msgs,
      responder_em_audio: !!(ultCli && ultCli.texto.startsWith('🎤')) });   // cliente falou em áudio → resposta em voz
  }
  return lista;
}

const espera = ms => new Promise(r => setTimeout(r, ms));
// resposta em voz: OGG/opus gerado pela ponte (TTS) → GO /send/media type=audio (sai como mensagem de voz)
async function enviarAudio(c, buf, transcricao) {
  const g = GO._lerConfig();
  if (!g || !g.token) throw new Error('GO sem configuração');
  try { await sock.sendPresenceUpdate('recording', c.jid); } catch { /* ok */ }
  await espera(Math.min(1500 + transcricao.length * 20, 4000));
  const f = new FormData();
  f.append('number', c.fone); f.append('type', 'audio'); f.append('caption', ''); f.append('filename', 'audio.ogg');
  f.append('file', new Blob([buf], { type: 'audio/ogg' }), 'audio.ogg');
  const r = await fetch(g.url + '/send/media', { method: 'POST', headers: { apikey: g.token }, body: f, signal: AbortSignal.timeout(60000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('GO ' + r.status + ' ' + String(j.error || j.message || '').slice(0, 120));
  const id = String((((j.data || {}).Info) || {}).ID || '') || null;
  db.prepare('INSERT OR IGNORE INTO mensagens(contato_id,wa_id,de_mim,autor,texto,em) VALUES(?,?,1,?,?,?)').run(c.id, id, 'ia', '🔊 Áudio: ' + transcricao, agora());
  log('IA respondeu em áudio', '…' + c.fone.slice(-4), Math.round(buf.length / 1024) + ' KB');
}
async function responder(b) {
  const c = db.prepare('SELECT * FROM contatos WHERE id=?').get(Number(b.chat_id));
  if (!c) return { ok: false, motivo: 'conversa não existe' };
  try {
    if (b.ultima_msg_em && b.ultima_msg_em !== c.ultima_cliente_em) return { ok: false, motivo: 'chegou mensagem nova — respondo de novo com tudo' };
    if (!iaAtende(c)) return { ok: false, motivo: 'IA não atende esta conversa' };
    if (!sock) return { ok: false, motivo: 'WhatsApp desconectado' };
    const msgs = (Array.isArray(b.mensagens) ? b.mensagens : []).map(m => String(m).trim()).filter(Boolean).slice(0, 4);
    let foiAudio = false;
    if (b.audio_b64 && msgs.length) {
      try { await enviarAudio(c, Buffer.from(String(b.audio_b64), 'base64'), msgs.join(' ')); foiAudio = true; }
      catch (e) { log('áudio falhou, vai texto:', e.message); }
    }
    for (const texto of foiAudio ? [] : msgs) {
      try { await sock.sendPresenceUpdate('composing', c.jid); } catch { /* ok */ }
      await espera(Math.min(1200 + texto.length * 30, 5000));
      const r = await sock.sendMessage(c.jid, { text: texto });
      db.prepare('INSERT OR IGNORE INTO mensagens(contato_id,wa_id,de_mim,autor,texto,em) VALUES(?,?,1,?,?,?)').run(c.id, r.key.id, 'ia', texto, agora());
    }
    try { await sock.sendPresenceUpdate('paused', c.jid); } catch { /* ok */ }
    const a = b.acao && typeof b.acao === 'object' ? b.acao : {};
    const etapa = b.passar_para_humano ? 'humano' : (ETAPAS.includes(a.etapa) ? a.etapa : (c.etapa === 'novo' ? 'conversando' : c.etapa));
    const valor = Number(a.valor) > 0 ? Number(a.valor) : c.valor;
    db.prepare('UPDATE contatos SET ultima_resposta_em=?, etapa=?, nome=COALESCE(NULLIF(?,\'\'),nome), interesse=COALESCE(NULLIF(?,\'\'),interesse), valor=?, resumo=COALESCE(NULLIF(?,\'\'),resumo), ia_pausada_ate=?, atualizado_em=? WHERE id=?')
      .run(c.ultima_cliente_em, etapa, String(a.nome || '').slice(0, 80), String(a.interesse || '').slice(0, 200), valor, String(b.resumo || '').slice(0, 300),
        b.passar_para_humano ? Date.now() + 12 * 3600e3 : c.ia_pausada_ate, agora(), c.id);
    log('IA respondeu', '…' + c.fone.slice(-4), msgs.length, 'msg', 'etapa', etapa);
    return { ok: true, enviadas: msgs.length, etapa };
  } finally { emAndamento.delete(c.id); }
}

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'SAMEORIGIN' }); next(); });

app.post('/api/whatsapp-go/evento', express.json({ limit: '30mb' }), (req, res) => {
  if (!GO.segredoOk(req)) return res.status(401).json({ erro: 'Acesso negado.' });
  let aceito = false;
  try { if (sock) aceito = sock.__receber(req.body || {}); } catch (e) { log('evento', e.message); }
  res.json({ ok: true, aceito });
});
app.use(express.json({ limit: '1mb' }));

// ponte de IA (token fora de app/)
const iaToken = () => { try { return fs.readFileSync(path.join(RAIZ, 'ia-token'), 'utf8').trim(); } catch { return ''; } };
function ponteOk(req) {
  const t = iaToken(), v = String(req.headers['x-ia-token'] || '');
  return t.length >= 24 && v.length === t.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(v));
}
app.get('/api/ia-interno/pendentes', (req, res) => {
  if (!ponteOk(req)) return res.status(401).json({ erro: 'negado' });
  res.json({ ligada: cfg().ia.ligada, whatsapp: wa.estado === 'conectado' ? 'conectado' : wa.estado, pendentes: wa.estado === 'conectado' ? pendentes() : [] });
});
app.post('/api/ia-interno/responder', async (req, res) => {
  if (!ponteOk(req)) return res.status(401).json({ erro: 'negado' });
  try { res.json(await responder(req.body || {})); } catch (e) { log('responder', e.message); res.status(500).json({ erro: e.message }); }
});
app.get('/api/ia-interno/midias', (req, res) => {
  if (!ponteOk(req)) return res.status(401).json({ erro: 'negado' });
  res.json({ midias: midiasPendentes() });
});
app.post('/api/ia-interno/midia', (req, res) => {
  if (!ponteOk(req)) return res.status(401).json({ erro: 'negado' });
  res.json(registrarLeitura(req.body || {}));
});

app.post('/api/login', (req, res) => {
  if (!senhaOk((req.body || {}).senha)) return res.status(401).json({ erro: 'Senha incorreta.' });
  const t = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessoes(token,expira) VALUES(?,?)').run(t, Date.now() + 30 * 86400e3);
  res.set('Set-Cookie', `sc=${t}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}`).json({ ok: true });
});
const api = express.Router();
api.use((req, res, next) => (logado(req) ? next() : res.status(401).json({ erro: 'Faça login.' })));
const h = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => res.status(e.status || 500).json({ erro: e.message }));

api.get('/estado', (req, res) => {
  const k = cfg();
  const contatos = db.prepare('SELECT * FROM contatos ORDER BY atualizado_em DESC').all().map(c => {
    const u = db.prepare('SELECT texto, autor, em FROM mensagens WHERE contato_id=? ORDER BY id DESC LIMIT 1').get(c.id);
    return { ...c, ultima: u || null, na_lista: naLista(c.fone), ia_atende: iaAtende(c), ia_pausada: c.ia_pausada_ate > Date.now(), escrevendo: emAndamento.has(c.id) };
  });
  res.json({ whatsapp: wa, config: { loja: k.loja, atendente: k.atendente, ia: k.ia, condicoes: k.condicoes }, contatos });
});
api.get('/contatos/:id/mensagens', (req, res) => res.json(db.prepare('SELECT id, de_mim, autor, texto, em FROM mensagens WHERE contato_id=? ORDER BY id').all(Number(req.params.id))));
api.put('/contatos/:id', h((req, res) => {
  const b = req.body || {}, id = Number(req.params.id);
  if (b.etapa && ETAPAS.includes(b.etapa)) db.prepare('UPDATE contatos SET etapa=?, atualizado_em=? WHERE id=?').run(b.etapa, agora(), id);
  if ('ia' in b) db.prepare('UPDATE contatos SET ia_pausada_ate=?, ultima_resposta_em=CASE WHEN ? THEN ultima_resposta_em ELSE ultima_cliente_em END WHERE id=?')
    .run(b.ia ? 0 : Date.now() + 365 * 86400e3, b.ia ? 1 : 0, id);
  res.json({ ok: true });
}));
api.post('/contatos/:id/enviar', h(async (req, res) => {
  const c = db.prepare('SELECT * FROM contatos WHERE id=?').get(Number(req.params.id));
  const texto = String((req.body || {}).texto || '').trim();
  if (!c || !texto) throw Object.assign(new Error('Mensagem vazia.'), { status: 400 });
  if (!sock || wa.estado !== 'conectado') throw Object.assign(new Error('WhatsApp desconectado.'), { status: 409 });
  const r = await sock.sendMessage(c.jid, { text: texto });
  db.prepare('INSERT OR IGNORE INTO mensagens(contato_id,wa_id,de_mim,autor,texto,em) VALUES(?,?,1,?,?,?)').run(c.id, r.key.id, 'equipe', texto, agora());
  db.prepare('UPDATE contatos SET ia_pausada_ate=?, ultima_resposta_em=ultima_cliente_em, atualizado_em=? WHERE id=?').run(Date.now() + 3600e3, agora(), c.id);
  res.json({ ok: true });
}));
api.post('/whatsapp/conectar', h(async (req, res) => res.json(await iniciarWhats((req.body || {}).telefone))));
api.post('/whatsapp/desconectar', h(async (req, res) => {
  if (sock) { try { await sock.logout(); } catch { /* ok */ } try { sock.end(); } catch { /* ok */ } }
  sock = null; wa = { estado: 'desconectado', qr: null, pin: null, fone: null, nome: null, erro: null };
  res.json(wa);
}));
api.put('/config', h((req, res) => {
  const b = req.body || {}, k = cfg();
  if (typeof b.ligada === 'boolean') k.ia.ligada = b.ligada;
  if ('fones' in b) k.ia.fones = String(b.fones || '').split(/[,;\n]+/).map(n => soDigitos(n).replace(/^(?!55)(\d{10,11})$/, '55$1')).filter(n => n.length >= 12 && n.length <= 13).slice(0, 10);
  if (typeof b.condicoes === 'string') k.condicoes = b.condicoes.slice(0, 4000);
  if (typeof b.atendente === 'string' && b.atendente.trim()) k.atendente = b.atendente.trim().slice(0, 30);
  salvarCfg(k);
  res.json({ ok: true, config: k });
}));
api.get('/produtos', (req, res) => res.json(db.prepare('SELECT * FROM produtos WHERE ativo=1 ORDER BY categoria, valor DESC').all()));
api.post('/produtos', h((req, res) => {
  const b = req.body || {};
  if (!String(b.nome || '').trim()) throw Object.assign(new Error('Informe o nome.'), { status: 400 });
  const r = db.prepare('INSERT INTO produtos(nome,categoria,valor,detalhes,estoque) VALUES(?,?,?,?,?)')
    .run(String(b.nome).trim(), b.categoria || '', Number(String(b.valor).replace(/\./g, '').replace(',', '.')) || null, b.detalhes || '', Number(b.estoque) || 0);
  res.json({ id: r.lastInsertRowid });
}));
api.put('/produtos/:id', h((req, res) => {
  const b = req.body || {};
  db.prepare('UPDATE produtos SET nome=?, categoria=?, valor=?, detalhes=?, estoque=? WHERE id=?')
    .run(String(b.nome || '').trim(), b.categoria || '', Number(String(b.valor).replace(/\./g, '').replace(',', '.')) || null, b.detalhes || '', Number(b.estoque) || 0, Number(req.params.id));
  res.json({ ok: true });
}));
api.delete('/produtos/:id', h((req, res) => { db.prepare('UPDATE produtos SET ativo=0 WHERE id=?').run(Number(req.params.id)); res.json({ ok: true }); }));
// vitrine pública (loja virtual): mesmo catálogo do CRM; "Finalizar pelo WhatsApp" abre conversa com o número conectado
app.get('/api/vitrine', (req, res) => {
  const k = cfg(), pix = (String(k.condicoes).match(/pix[^\n]*?(\d{1,2})\s*%/i) || [])[1];
  res.json({ loja: k.loja, whatsapp: wa.estado === 'conectado' ? wa.fone : null, pix: pix ? Number(pix) : 0,
    produtos: db.prepare('SELECT id, nome, categoria, valor, detalhes, estoque FROM produtos WHERE ativo=1 ORDER BY categoria, valor DESC').all() });
});
app.use('/api', api);

app.get(['/loja', '/loja/'], (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'loja.html')));
app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: 0 }));
app.use((req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

if (require.main === module) {
  const porta = Number(process.env.PORT) || 3210;
  app.listen(porta, process.env.HOST || '127.0.0.1', () => log(`ShopCell no ar em ${process.env.HOST || '127.0.0.1'}:${porta}`));
  // volta sozinho se já tinha pareado
  if (fs.existsSync(path.join(DATA, 'whatsapp-go', 'creds.json'))) iniciarWhats().catch(e => log('retomar', e.message));
}
module.exports = { app, db, perfil };
