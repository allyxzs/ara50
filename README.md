<div align="center">
  <img src="assets/ara-50-logo.png" alt="ARA 50" width="420">
  <h1>ARA 50 · Webhook Event Processor</h1>
  <p>Webhooks confiáveis com validação HMAC, idempotência e uma fila persistente com dead-letter.</p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-22.5%2B-43853D?logo=node.js&logoColor=white" alt="Node.js 22.5+">
    <img src="https://img.shields.io/badge/SQLite-WAL-003B57?logo=sqlite&logoColor=white" alt="SQLite WAL">
    <img src="https://img.shields.io/badge/security-HMAC--SHA256-6F91DF" alt="HMAC SHA-256">
    <img src="https://img.shields.io/badge/license-MIT-36C98B" alt="MIT license">
  </p>
</div>

## Visão do produto

O ARA 50 fica entre os serviços que emitem eventos e o sistema que precisa recebê-los. Cada solicitação passa por verificação da assinatura sobre os bytes originais, deduplicação e uma fila SQLite durável. Um worker entrega os eventos em ordem, agenda novas tentativas com backoff exponencial e estaciona falhas permanentes na dead-letter.

<p align="center"><img src="assets/ara50-dashboard.png" alt="Prévia do painel ARA 50 com métricas, fila de eventos e pipeline de segurança" width="100%"></p>

<p align="center"><em>Prévia do painel de operações</em></p>

### O fluxo em movimento

<p align="center"><img src="assets/ara50-pipeline.gif" alt="Fluxo de evento passando por recebimento, verificação HMAC, idempotência e entrega" width="760"></p>

### Pronto para telas pequenas

<p align="center"><img src="assets/ara50-mobile.png" alt="Prévia móvel do painel com cartões de status e eventos" width="360"></p>

## O que vem incluído

- **Assinatura HMAC-SHA256:** compara a assinatura em tempo constante sobre o corpo bruto; timestamps assinados podem ser limitados por idade.
- **Idempotência durável:** combina origem e `Idempotency-Key` ou `X-Event-Id`; sem uma chave explícita, usa o SHA-256 do corpo.
- **Fila persistente:** SQLite em modo WAL mantém os eventos mesmo depois de reiniciar o processo.
- **Entrega resiliente:** worker com tentativas limitadas, backoff exponencial e timeout por destino.
- **Dead-letter e replay:** falhas finais ficam visíveis no painel e podem voltar à fila com um clique.
- **Console de operações:** métricas, filtros de estado, detalhes dos eventos e envio de evento demonstrativo.
- **Sem dependências de runtime:** implementado com APIs nativas do Node.js, incluindo `node:sqlite`.

## Começar localmente

Requer **Node.js 22.5 ou superior**. A fila e as páginas do painel não precisam de instalação de pacotes.

```bash
cp .env.example .env
```

Edite `.env` e substitua `WEBHOOK_SECRET` e `ADMIN_TOKEN` por valores aleatórios. Configure `TARGET_URL` com o endpoint HTTP que receberá os eventos, então inicie o serviço:

```bash
npm start
```

Abra `http://localhost:3400` e informe o `ADMIN_TOKEN` no botão de configurações do painel. Se `TARGET_URL` ficar vazio, o serviço continua recebendo eventos e mantém a fila; a entrega começa quando um destino estiver configurado.

> Os valores de desenvolvimento do arquivo `.env.example` não devem ser usados em uma implantação acessível pela rede.

## Enviar um webhook assinado

O cabeçalho obrigatório é `X-Webhook-Signature: sha256=<hex>`. O HMAC é calculado sobre os bytes exatos enviados no corpo. Este exemplo usa OpenSSL e mantém o payload idêntico entre a assinatura e o `curl`:

```bash
export WEBHOOK_SECRET='use-o-mesmo-segredo-configurado-no-servico'
PAYLOAD='{"id":"evt_123","type":"payment.succeeded","data":{"order":"ord_42"}}'
SIGNATURE=$(printf '%s' "$PAYLOAD" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | sed 's/^.*= //')

curl -i http://localhost:3400/webhooks/checkout \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: evt_123' \
  -H "X-Webhook-Signature: sha256=$SIGNATURE" \
  --data-binary "$PAYLOAD"
```

Uma primeira entrega retorna `202 Accepted`. Repetir a mesma origem e chave retorna `200 OK` com `duplicate: true`, sem criar outra tarefa.

Para proteger contra reenvio de uma solicitação capturada, assine também um timestamp em segundos no formato `timestamp.corpo` e envie-o em `X-Webhook-Timestamp`. O servidor rejeita timestamps fora de `SIGNATURE_TOLERANCE_SECONDS` (padrão: 300 segundos). O cabeçalho de timestamp e o corpo precisam ser usados exatamente na assinatura:

```text
HMAC_SHA256(secret, timestamp + "." + raw_body)
```

Sem o cabeçalho de timestamp, a assinatura permanece `HMAC_SHA256(secret, raw_body)`.

## Operar pela API

As rotas administrativas usam `Authorization: Bearer <ADMIN_TOKEN>`.

| Método | Rota | Uso |
|---|---|---|
| `GET` | `/api/health` | Estado básico do processo |
| `GET` | `/api/stats` | Contagens por estado |
| `GET` | `/api/events?status=dead_letter&limit=50` | Lista de eventos; filtros `pending`, `processing`, `delivered` ou `dead_letter` |
| `GET` | `/api/events/:id` | Payload, cabeçalhos seguros e resultado da entrega |
| `POST` | `/api/events/:id/retry` | Retorna um item da dead-letter à fila |

Exemplo para consultar a fila:

```bash
curl http://localhost:3400/api/events \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

O destino recebe um `POST` com o corpo original e estes metadados:

| Cabeçalho | Descrição |
|---|---|
| `X-Ara-Event-Id` | Identificador interno estável do evento |
| `X-Ara-Source` | Origem informada em `/webhooks/:source` |
| `X-Ara-Attempt` | Número da tentativa atual |

Respostas HTTP entre `200` e `299` concluem a entrega. Outros status e erros de rede são repetidos até `MAX_ATTEMPTS`; depois, o evento é marcado como `dead_letter`.

## Configuração

| Variável | Padrão | Descrição |
|---|---:|---|
| `PORT` | `3400` | Porta HTTP |
| `WEBHOOK_SECRET` | segredo de desenvolvimento | Segredo HMAC de entrada |
| `ADMIN_TOKEN` | token de desenvolvimento | Protege as rotas e o painel |
| `TARGET_URL` | vazio | Destino HTTP de saída; vazio pausa entregas |
| `DB_PATH` | `./data/ara50.sqlite` | Caminho da fila persistente |
| `MAX_ATTEMPTS` | `5` | Máximo de entregas por evento |
| `RETRY_BASE_MS` | `1500` | Intervalo inicial do backoff exponencial |
| `SIGNATURE_TOLERANCE_SECONDS` | `300` | Idade máxima de assinatura com timestamp |
| `MAX_BODY_BYTES` | `1048576` | Limite do corpo recebido (até 10 MB) |

## Modelo de processamento

```text
Webhook → HMAC → chave idempotente → fila SQLite → worker → destino HTTP
                                                  ↘ falha final → dead-letter
```

Uma resposta de destino pode se perder depois de o destinatário já ter executado o evento. Como qualquer fila com entrega HTTP e reenvios, a entrega é **at-least-once**: o destinatário deve usar `X-Ara-Event-Id` para deduplicar seus próprios efeitos colaterais. A deduplicação de entrada impede criar cópias da mesma origem e chave.

## Estrutura

```text
src/server.js       Servidor HTTP, assinatura, API e worker
public/             Console de operações
assets/             Logo, prévias e animação do fluxo
data/               Banco SQLite criado na primeira execução
.env.example        Configuração de referência
Dockerfile          Imagem Node.js com volume persistente para o banco
```

## Testes

```bash
npm test
```

A suíte (`tests/guards.test.mjs`, Node test runner, sem subir o servidor nem usar segredos reais) exercita as guardas puras: assinatura HMAC válida/adulterada/ausente, timestamp assinado dentro e fora da tolerância, token administrativo exato, persistência apenas de cabeçalhos permitidos com teto de 500 caracteres e invariantes da fila (unicidade origem+chave, estados, backoff com teto, timeout de entrega e limite de corpo). CI: o workflow ainda precisa ser adicionado manualmente pela interface do GitHub.

## Licença

Distribuído sob a licença [MIT](LICENSE).
