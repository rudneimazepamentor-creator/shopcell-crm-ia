# ShopCell — CRM com vendedora de IA no WhatsApp

Sistema construído **ao vivo, durante uma reunião** (09/12/2026), para mostrar o método DOMINA.IA na prática:
a loja conecta o WhatsApp dela, a IA atende e vende pelo catálogo, e a equipe acompanha tudo num CRM simples.

> Os produtos e preços do catálogo são **exemplos inventados**, editáveis na tela. Nenhum dado de cliente,
> telefone ou chave está neste repositório.

## O que ele faz

| Área | Como funciona |
|---|---|
| **Conectar WhatsApp** | QR Code ou código de pareamento, direto na tela. Instância própria na Evolution GO. |
| **Vendedora de IA ("Lia")** | Responde no WhatsApp da loja: entende a necessidade com uma pergunta por vez, recomenda até 2 produtos do catálogo, mostra condições (Pix, parcelamento), quebra objeção com argumento real e passa para humano no fechamento. |
| **Áudio, foto, PDF** | Áudio do cliente chega transcrito; foto/vídeo/PDF chegam descritos. Cliente mandou áudio → a IA responde em áudio. |
| **CRM por etapa** | Cada contato tem etapa (`novo → conversando → proposta → fechado / perdido / humano`), interesse, valor e resumo, atualizados pela própria IA. |
| **Catálogo** | Produtos, categoria, preço, estoque e detalhes editáveis. Só o que está aqui entra no prompt. |
| **Vitrine pública** | `/loja`: catálogo com carrinho e botão "Finalizar pelo WhatsApp" (abre o WhatsApp da loja com o pedido escrito). |

## Travas de segurança (no código, não no prompt)

- **Números de teste:** a IA só responde aos números da lista `ia.fones`. Todos os outros são só gravados.
- Comparação de telefone pelos **8 últimos dígitos** (com e sem o nono dígito viram o mesmo contato).
- Alguém da loja respondeu (pelo celular ou pelo CRM) → a IA **pausa 1 h** naquela conversa. Passou para humano → **pausa 12 h**.
- A IA se apresenta como assistente virtual na primeira mensagem.
- Espera 5 s de silêncio (o cliente pode estar digitando) e reconfere antes de enviar: se chegou mensagem nova, descarta e responde com tudo.
- Nunca inventa preço, prazo, taxa de entrega, valor de avaliação de usado ou desconto fora das condições cadastradas.

## Arquitetura

```
Cliente ⇄ WhatsApp da loja
              │  Evolution GO (instância "minha-loja", webhook com segredo)
              ▼
   ┌──────────────────────────┐        GET  /api/ia-interno/pendentes
   │ app (este repositório)   │ ◄──────────────────────────────┐
   │ Node 20 + Express 5      │                                │
   │ SQLite (better-sqlite3)  │        POST /api/ia-interno/responder
   │ public/index.html (CRM)  │ ──────────────────────────────►│
   │ public/loja.html (vitrine)                       ┌──────────────────────┐
   └──────────────────────────┘                     │ ponte de IA          │
              ▲                                     │ ponte-ia-exemplo.js  │
       equipe no navegador (senha)                  │ (Claude pelo plano)  │
                                                    └──────────────────────┘
```

**Por que a IA fica fora do app:** o app não guarda nenhuma chave de IA. Ele monta o *prompt* (`perfil()` em
`src/server.js`: identidade da vendedora, método de venda, regras duras, catálogo, condições e dados do cliente) e
entrega à ponte. A ponte chama o modelo e devolve um JSON. Trocar de modelo não mexe no sistema.

### Arquivos

| Arquivo | Papel |
|---|---|
| `src/server.js` | Banco, login, CRM, catálogo, montagem do prompt, travas, envio de texto e áudio, rotas |
| `src/whatsapp-go.js` | Conector da Evolution GO com a mesma interface de socket do Baileys (QR, pareamento, envio, presença "digitando…") |
| `public/index.html` | CRM da equipe (conversas, etapas, catálogo, configuração da IA, conexão do WhatsApp) |
| `public/loja.html` | Vitrine pública com carrinho → WhatsApp |
| `ponte-ia-exemplo.js` | Ponte de IA mínima (texto) usando o Claude Code CLI do seu plano |
| `definir-senha.js` | Define a senha de acesso do CRM (guarda só o hash) |

### Banco (SQLite, criado sozinho)
`config` (loja, atendente, IA ligada, números de teste, condições, hash da senha) · `sessoes` · `contatos`
(etapa, interesse, valor, resumo, pausa da IA) · `mensagens` (quem falou: cliente, loja ou IA) · `midias` · `produtos`.

### Contrato da ponte de IA

`GET /api/ia-interno/pendentes` (cabeçalho `x-ia-token`) devolve as conversas em que é a vez da IA:

```json
{"ligada": true, "whatsapp": "conectado", "pendentes": [{
  "chat_id": 12, "ultima_msg_em": "2026-12-09T22:10:00.000Z",
  "contato": {"nome": "Cliente"},
  "perfil": {"sistema": "Você é Lia, consultora de vendas…", "contexto": "LOJA… CONDIÇÕES… CATÁLOGO… CLIENTE…"},
  "mensagens": [{"de_mim": false, "texto": "Oi, tem iPhone?", "em": "…"}],
  "responder_em_audio": false}]}
```

`POST /api/ia-interno/responder` recebe a resposta da IA (o app valida e envia):

```json
{"chat_id": 12, "ultima_msg_em": "2026-12-09T22:10:00.000Z",
 "mensagens": ["Oi! Sou a Lia, assistente virtual da ShopCell 😊", "Você procura para foto, jogo ou trabalho?"],
 "passar_para_humano": false, "resumo": "quer iPhone, ainda sem faixa de preço",
 "acao": {"etapa": "conversando", "nome": "", "interesse": "iPhone", "valor": null},
 "audio_b64": "(opcional: OGG/opus quando responder_em_audio = true)"}
```

As rotas `GET /api/ia-interno/midias` e `POST /api/ia-interno/midia` servem para a ponte baixar áudio/foto/PDF
e devolver a transcrição ou descrição. O exemplo incluído não implementa essa parte.

## Como rodar

Pré-requisitos: Node 20, uma Evolution GO acessível, Claude Code CLI autenticado no seu plano.

```bash
npm install
node definir-senha.js 'uma-senha-forte'
# segredos FORA da pasta do app (uma pasta acima), com permissão 600:
cp go-instancia.example.json ../go-instancia.json && chmod 600 ../go-instancia.json   # preencha
openssl rand -hex 24 > ../ia-token && chmod 600 ../ia-token
PORT=3210 HOST=127.0.0.1 ./start.sh
# em outro terminal:
IA_TOKEN="$(cat ../ia-token)" APP_URL=http://127.0.0.1:3210 node ponte-ia-exemplo.js
```

Depois: entre no CRM, conecte o WhatsApp pelo QR, cadastre seus **números de teste** e converse com a loja a partir deles.
Só abra para todos os clientes depois de uma rodada de conversas de teste aprovadas.

## Aproveitando no seu negócio

Este é um exemplo pequeno do método (ver o repositório **metodo-criacao-de-sistemas**). Para o seu sistema, não
copie a ShopCell: faça o diagnóstico do seu processo, escreva o processo novo e só então reaproveite as peças que
servem (conector de WhatsApp, contrato da ponte, travas, CRM por etapa).
