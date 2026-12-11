// Conector do WhatsApp pela Evolution GO (whatsmeow), reaproveitado de outro sistema nosso sem mudança de lógica.
// Mesmo desenho do whatsapp.js: fabricaGo() devolve um objeto com a interface do socket do Baileys que criarConector() já usa
// (ev.on connection.update / messages.upsert, user, requestPairingCode, sendMessage, sendPresenceUpdate, logout, end), de modo que
// a Central, a IA e a tela "Conectar WhatsApp" não mudam.
//
//   entrada: a GO chama POST /api/whatsapp-go/evento?s=<segredo> (webhook da instância da loja) → sock.__receber(evento)
//   saída:   o app chama a API da GO em 127.0.0.1:4088 com o token DA INSTÂNCIA (nunca a chave global)
//   estado:  consulta /instance/status a cada poucos segundos (a GO 0.7.3 não religa a instância sozinha depois de reiniciar)
//
// Configuração fora de app/ (segredos fora do código): ../go-instancia.json, modo 600, dono = usuário do app:
//   { "url": "http://127.0.0.1:4088", "nome": "minha-loja", "token": "<token da instância>", "segredo": "<segredo do webhook>",
//     "webhook": "http://<ip-do-app-visto-pela-GO>:<porta>/api/whatsapp-go/evento" }
// O conector só vira o ativo se existir o arquivo-flag ../conector-go (neste repositório a GO é o único conector).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const U = require('./util');

const RAIZ = path.join(__dirname, '..', '..');                       // pasta acima de app/ (fora do código)
const ARQ_CONFIG = () => process.env.GO_INSTANCIA_FILE || path.join(RAIZ, 'go-instancia.json');
const ARQ_FLAG = () => process.env.CONECTOR_GO_FILE || path.join(RAIZ, 'conector-go');
const EVENTOS = ['MESSAGE', 'SEND_MESSAGE', 'CONNECTION'];
const IDADE_MAX_VIVA_MS = 6 * 3600 * 1000;      // mensagem mais velha que isto (sincronização após queda longa) só é guardada, não abre atendimento

const flagAtiva = () => { try { return fs.existsSync(ARQ_FLAG()); } catch { return false; } };

let cacheCfg = null;
function lerConfig() {
  if (cacheCfg && Date.now() - cacheCfg.em < 30000) return cacheCfg.v;
  let v = null;
  try { v = JSON.parse(fs.readFileSync(ARQ_CONFIG(), 'utf8')); } catch { v = null; }
  cacheCfg = { em: Date.now(), v };
  return v;
}
// confere o segredo do webhook sem vazar tempo
function segredoOk(req) {
  const c = lerConfig();
  const esperado = String((c && c.segredo) || '');
  const veio = String((req.query && req.query.s) || req.headers['x-go-segredo'] || '');
  if (esperado.length < 24 || veio.length !== esperado.length) return false;
  return crypto.timingSafeEqual(Buffer.from(veio), Buffer.from(esperado));
}

// ---------- JIDs ----------
const semDispositivo = j => typeof j === 'string' ? j.replace(/:\d+@/, '@') : '';
const ehPn = j => typeof j === 'string' && /@s\.whatsapp\.net$/.test(j);
const ehLid = j => typeof j === 'string' && /@lid$/.test(j);
const ehIgnorado = j => !j || /@(g\.us|broadcast|newsletter)$/.test(j) || j === 'status@broadcast';
const paraEpoch = ts => {
  if (typeof ts === 'number') return Math.floor(ts);
  const t = Date.parse(String(ts || '').replace(/(\.\d{3})\d+/, '$1'));
  return Number.isFinite(t) ? Math.floor(t / 1000) : Math.floor(Date.now() / 1000);
};
const pegar = (o, ...nomes) => { if (!o || typeof o !== 'object') return undefined; for (const n of nomes) { if (o[n] != null && o[n] !== '') return o[n]; } const mapa = {}; for (const k of Object.keys(o)) mapa[k.toLowerCase()] = k; for (const n of nomes) { const k = mapa[n.toLowerCase()]; if (k && o[k] != null && o[k] !== '') return o[k]; } return undefined; };

// ---------- fábrica ----------
// opcoes: { pastaSessao, aoLog, config (teste), fetchImpl (teste), intervalos (teste) }
async function fabricaGo({ pastaSessao, aoLog, config, fetchImpl, intervalos } = {}) {
  const cfg = config || lerConfig();
  if (!cfg || !cfg.url || !cfg.token) throw new Error('Evolution GO sem configuração (go-instancia.json)');
  const http = fetchImpl || fetch;
  const T = { qr: 3000, normal: 20000, reconectar: 60000, semLogin: 20000, pareamento: 180000, falha: 10000, religar: 5000, ...(intervalos || {}) };
  const log = m => { if (aoLog) aoLog(m); };
  const ev = new EventEmitter();
  const arqMarca = path.join(pastaSessao, 'creds.json');            // marcador de "já pareou": o conector usa creds.json → me.id
  const arqLid = path.join(pastaSessao, 'lid-map.json');
  const webhookUrl = cfg.webhook && cfg.segredo ? `${cfg.webhook}?s=${encodeURIComponent(cfg.segredo)}` : '';

  const lerMarca = () => { try { const c = JSON.parse(fs.readFileSync(arqMarca, 'utf8')); return c && c.me && c.me.id ? c : null; } catch { return null; } };
  const gravarMarca = jid => { try { fs.mkdirSync(pastaSessao, { recursive: true }); fs.writeFileSync(arqMarca, JSON.stringify({ me: { id: jid || 'go:' + cfg.nome } })); } catch (e) { log('marcador: ' + e.message); } };
  const apagarMarca = () => { try { fs.rmSync(arqMarca, { force: true }); } catch { /* ok */ } };

  // mapa LID → telefone (a GO entrega o eco das mensagens da IA endereçado ao @lid, sem telefone)
  let lidMap = {};
  try { lidMap = JSON.parse(fs.readFileSync(arqLid, 'utf8')) || {}; } catch { lidMap = {}; }
  let gravandoLid = null;
  const aprender = (lid, pn) => {
    if (!ehLid(lid) || !ehPn(pn) || lidMap[lid] === pn) return;
    lidMap[lid] = pn;
    clearTimeout(gravandoLid);
    gravandoLid = setTimeout(() => { try { fs.mkdirSync(pastaSessao, { recursive: true }); fs.writeFileSync(arqLid, JSON.stringify(lidMap)); } catch { /* ok */ } }, 1500);
    if (gravandoLid.unref) gravandoLid.unref();
  };
  const idsEnviados = new Map();     // id da mensagem que a IA mandou → jid da conversa (para casar o eco)

  // ---------- chamadas à API da GO ----------
  async function chamar(metodo, caminho, corpo, ms = 20000) {
    let r;
    try {
      r = await http(cfg.url + caminho, { method: metodo, headers: { apikey: cfg.token, 'content-type': 'application/json' }, body: corpo === undefined ? undefined : JSON.stringify(corpo), signal: AbortSignal.timeout(ms) });
    } catch (e) { throw Object.assign(new Error('Evolution GO inacessível (' + (e.name || 'erro') + ')'), { rede: true }); }
    const txt = await r.text();
    let j; try { j = JSON.parse(txt); } catch { j = { raw: txt.slice(0, 200) }; }
    if (!r.ok) throw Object.assign(new Error(String(j.error || j.message || j.raw || 'Evolution GO respondeu ' + r.status).slice(0, 200)), { status: r.status });
    return j;
  }
  const registrarWebhook = () => chamar('POST', '/instance/connect', { ...(webhookUrl ? { webhookUrl } : {}), subscribe: EVENTOS });

  // ---------- estado ----------
  let encerrado = false, aberto = false, codigoModo = false, ultimoQr = null, ultConnect = 0, tentativasReligar = 0, semLoginDesde = 0, falhasRede = 0, temporizador = null;
  const inicioPareamento = Date.now();
  const emitir = (nome, dados) => { if (!encerrado) ev.emit(nome, dados); };
  const erroCodigo = (codigo, msg) => Object.assign(new Error(msg || 'conexão encerrada'), { output: { statusCode: codigo } });

  const sock = {
    ev, user: null, __registrado: !!lerMarca(),
    __motivo: e => { const c = e && e.output && e.output.statusCode; return { codigo: c, sair: c === 401, reiniciar: false, expirou: c === 408 }; },
    signalRepository: { lidMapping: { getPNForLID: async lid => lidMap[semDispositivo(lid)] || null } },
  };

  function abrir(jid, nome) {
    const j = semDispositivo(jid) || (lerMarca() && ehPn(lerMarca().me.id) ? lerMarca().me.id : '');
    sock.user = { id: j, name: nome || (sock.user && sock.user.name) || '' };
    sock.__registrado = true;
    gravarMarca(j);
    aberto = true; tentativasReligar = 0; semLoginDesde = 0; codigoModo = false;
    emitir('connection.update', { connection: 'open' });
    log('conectado (GO)');
  }
  function fechar(codigo, msg) {
    if (encerrado) return;
    clearTimeout(temporizador);
    emitir('connection.update', { connection: 'close', lastDisconnect: { error: erroCodigo(codigo, msg) } });
    encerrado = true;
  }
  const agendar = ms => { if (encerrado) return; clearTimeout(temporizador); temporizador = setTimeout(tick, ms); if (temporizador.unref) temporizador.unref(); };

  async function tick() {
    if (encerrado) return;
    let proximo = T.normal;
    try {
      const st = (await chamar('GET', '/instance/status', undefined, 15000)).data || {};
      falhasRede = 0;
      if (encerrado) return;
      const logado = !!(pegar(st, 'LoggedIn') && pegar(st, 'Connected'));
      if (logado) {
        if (!aberto) abrir('', pegar(st, 'Name'));
        agendar(T.normal); return;
      }
      if (aberto) { aberto = false; semLoginDesde = Date.now(); log('GO sem login — aguardando a GO voltar'); }
      if (lerMarca()) {
        // já pareou antes: a GO precisa ser religada (não pede QR)
        if (!semLoginDesde) semLoginDesde = Date.now();
        proximo = T.religar;
        if (Date.now() - semLoginDesde >= T.semLogin && Date.now() - ultConnect >= T.reconectar) {
          ultConnect = Date.now(); tentativasReligar++;
          log('religando a instância na GO (tentativa ' + tentativasReligar + ')');
          await registrarWebhook().catch(e => log('religar: ' + e.message));
        }
        if (tentativasReligar > 4) {
          // a GO não aceita a sessão: foi desfeita no celular. Volta ao pareamento (a tela mostra o QR).
          log('sessão não voltou — pedindo novo pareamento');
          apagarMarca(); sock.__registrado = false; tentativasReligar = 0; semLoginDesde = 0; ultConnect = 0;
        }
      } else {
        // sem sessão: pareamento por QR (ou por código, se a tela pediu)
        if (Date.now() - inicioPareamento > T.pareamento) return fechar(408, 'o pareamento expirou');
        proximo = T.qr;
        if (!pegar(st, 'Connected') && Date.now() - ultConnect >= 15000) { ultConnect = Date.now(); await registrarWebhook(); }
        if (!codigoModo) {
          try {
            const q = (await chamar('GET', '/instance/qr', undefined, 15000)).data || {};
            if (q.code && q.code !== ultimoQr) { ultimoQr = q.code; emitir('connection.update', { qr: q.code }); }
          } catch (e) {
            if (e.rede) throw e;
            if (Date.now() - ultConnect >= 15000) { ultConnect = Date.now(); await registrarWebhook().catch(() => {}); }
          }
        }
      }
    } catch (e) {
      falhasRede++;
      log('GO: ' + e.message + ' (falha ' + falhasRede + ')');
      if (falhasRede >= 8) return fechar(500, e.message);      // ~2 min sem a GO: o conector reconecta com recuo
      proximo = T.falha;
    }
    agendar(proximo);
  }

  // ---------- entrada: evento da GO → formato do Baileys ----------
  function traduzirMensagem(payload) {
    const d = payload.data || {};
    const info = d.Info || {};
    const chat = semDispositivo(pegar(info, 'Chat') || '');
    const id = String(pegar(info, 'ID') || '');
    if (!chat || !id || !d.Message || typeof d.Message !== 'object' || ehIgnorado(chat) || pegar(info, 'IsGroup')) return null;
    const deMim = !!pegar(info, 'IsFromMe');
    const altInfo = semDispositivo(pegar(info, deMim ? 'RecipientAlt' : 'SenderAlt') || '');
    let remoteJid = chat, alt;
    if (ehLid(chat)) {
      let pn = ehPn(altInfo) ? altInfo : '';
      if (pn) aprender(chat, pn); else pn = lidMap[chat] || (deMim ? idsEnviados.get(id) : '') || '';
      if (ehPn(pn)) { remoteJid = pn; alt = chat; }
    } else if (ehPn(chat) && ehLid(altInfo)) { aprender(altInfo, chat); alt = altInfo; }   // 09-Dez: leva o @lid junto, para unir com a conversa que começou por ele
    // o número da loja aparece como Sender nas mensagens dela: completa o usuário quando a conexão abriu sem o jid
    if (deMim && aberto && sock.user && !sock.user.id && ehPn(semDispositivo(pegar(info, 'Sender') || ''))) abrir(pegar(info, 'Sender'), sock.user.name);
    const ts = paraEpoch(pegar(info, 'Timestamp'));
    const w = { key: { remoteJid, fromMe: deMim, id, ...(alt ? { remoteJidAlt: alt } : {}) }, messageTimestamp: ts, message: d.Message };
    if (!deMim && pegar(info, 'PushName')) w.pushName = String(pegar(info, 'PushName'));
    return w;
  }

  sock.__receber = function receber(payload) {
    if (encerrado || !payload || typeof payload !== 'object') return false;
    if (payload.instanceName && cfg.nome && payload.instanceName !== cfg.nome) return false;
    const d = payload.data || {};
    switch (payload.event) {
      case 'Message': case 'SendMessage': {
        const w = traduzirMensagem(payload);
        if (!w) return false;
        const tipo = Date.now() - w.messageTimestamp * 1000 > IDADE_MAX_VIVA_MS ? 'append' : 'notify';
        emitir('messages.upsert', { messages: [w], type: tipo });
        return true;
      }
      case 'Connected': case 'PairSuccess': {
        const jid = semDispositivo(pegar(d, 'jid', 'ID') || '');
        if (!ehPn(jid)) return false;                 // "Connected" sem jid = só o socket subiu (modo QR)
        abrir(jid, pegar(d, 'pushName', 'BusinessName'));
        return true;
      }
      case 'LoggedOut':
        apagarMarca(); sock.__registrado = false; aberto = false;
        fechar(401, 'desconectado pelo celular');
        return true;
      case 'Disconnected': case 'ConnectFailure': case 'TemporaryBan':
        if (aberto) { aberto = false; semLoginDesde = Date.now(); log('GO avisou: ' + payload.event); agendar(2000); }
        return true;
      default: return false;
    }
  };

  // ---------- saída ----------
  const numeroDe = jid => {
    const j = semDispositivo(String(jid || ''));
    if (ehIgnorado(j)) throw new Error('conversa de grupo não é atendida');
    return ehLid(j) ? j : U.soDigitos(j.split('@')[0]);
  };
  sock.sendMessage = async (jid, conteudo) => {
    if (!conteudo || typeof conteudo.text !== 'string' || !conteudo.text) throw new Error('só texto é enviado por este conector');
    if (!aberto) throw new Error('WhatsApp desconectado');
    const r = await chamar('POST', '/send/text', { number: numeroDe(jid), text: conteudo.text }, 30000);
    const info = ((r.data || {}).Info) || {};
    const id = String(pegar(info, 'ID') || '');
    if (!id) throw new Error('A GO não devolveu o id da mensagem');
    idsEnviados.set(id, semDispositivo(jid));
    if (idsEnviados.size > 300) idsEnviados.delete(idsEnviados.keys().next().value);
    return { key: { id, remoteJid: jid, fromMe: true }, messageTimestamp: paraEpoch(pegar(info, 'Timestamp')) };
  };
  sock.onWhatsApp = async fone => {
    const r = await chamar('POST', '/user/check', { number: [U.soDigitos(fone)] }, 15000);
    const u = (((r || {}).data || {}).Users || [])[0] || {};
    if (!u.IsInWhatsapp) return [];
    const lid = semDispositivo(String(u.JID || u.RemoteJID || ''));
    const pn = semDispositivo(String(u.Query || '').replace(/^\+/, ''));
    // 02-Dez-2026: enviar ao @lid separava a conversa (eco no @lid, resposta do cliente no telefone) e a IA respondia sem histórico.
    if (ehPn(pn)) { if (ehLid(lid)) aprender(lid, pn); return [{ exists: true, jid: pn, lid: ehLid(lid) ? lid : null }]; }
    return [{ exists: true, jid: lid }];
  };
  // mídia recebida (áudio, foto, vídeo, PDF): a GO baixa e decifra a partir da própria mensagem
  sock.__baixarMidia = async message => {
    if (!aberto) throw new Error('WhatsApp desconectado');
    const r = await chamar('POST', '/message/downloadmedia', { message }, 90000);
    const durl = String(((r || {}).data || {}).base64 || '');
    const raw = durl.includes(',') ? durl.slice(durl.indexOf(',') + 1) : durl;
    if (!raw) throw new Error('a GO não devolveu a mídia');
    return { buf: Buffer.from(raw, 'base64'), mime: (durl.match(/^data:([^;,]+)/) || [])[1] || '' };
  };
  sock.sendPresenceUpdate = async (estado, jid) => {
    if (!aberto) return;
    await chamar('POST', '/message/presence', { number: numeroDe(jid), state: estado === 'composing' || estado === 'recording' ? 'composing' : 'paused', isAudio: estado === 'recording', delay: 0 }, 8000);
  };
  sock.requestPairingCode = async fone => {
    const r = await chamar('POST', '/instance/pair', { phone: U.soDigitos(fone), subscribe: EVENTOS }, 30000);
    const codigo = String(pegar(r.data || {}, 'PairingCode', 'pairingCode') || '').replace(/[^A-Za-z0-9]/g, '');
    if (codigo.length < 8) throw new Error('A GO não devolveu o código de pareamento');
    codigoModo = true;                      // a partir daqui não pedimos mais QR (os dois não convivem)
    return codigo;
  };
  sock.logout = async () => {
    try { await chamar('DELETE', '/instance/logout', undefined, 15000); }
    catch { try { await chamar('POST', '/instance/disconnect', undefined, 15000); } catch { /* instância sem sessão */ } }
    apagarMarca(); aberto = false;
  };
  sock.end = () => { encerrado = true; clearTimeout(temporizador); clearTimeout(gravandoLid); };

  log('socket criado (GO)');
  setTimeout(tick, 0);
  return sock;
}

// Opções para criarConector() quando o conector GO está ativo: pasta de sessão PRÓPRIA (nunca a do Baileys, que
// continua intacta para o rollback) e sem as contenções provisórias do Baileys.
const opcoesConector = dataDirBanco => ({ fabrica: fabricaGo, pastaSessao: path.join(dataDirBanco, 'whatsapp-go'), reciclagem: false, historicoViva: false, nome: 'go' });

module.exports = { fabricaGo, flagAtiva, segredoOk, opcoesConector, _lerConfig: lerConfig, _limparCache: () => { cacheCfg = null; } };
