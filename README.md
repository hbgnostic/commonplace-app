# Commonplace

A private canvas for what you're learning. Pull in links, screenshots and notes about a topic,
arrange them on cards, and keep a board per subject: a commonplace book for the web. It works
with any BRC-100 wallet, and the server never sees what you collect.

- The app: https://commonplace.utxoengineer.com
- What it is, and its limits: https://utxoengineer.com/commonplace/

There's no account. Your wallet's identity key is your login, and the key that encrypts your
boards comes from your wallet too, so the same boards open on any device with the same wallet.
Everything is encrypted in the browser before it's uploaded. Using it puts nothing on-chain;
the only payment is if you choose to buy more storage (10 MB is free).

## Run it

```sh
bun install
bun run start          # builds the page and serves http://127.0.0.1:8090
bun run test           # unit tests, then end-to-end against a scratch server with throwaway wallets
bun run test:ui        # the UI in headless Chrome, with a throwaway in-page wallet
```

Open `http://localhost:8090` and choose a wallet:

- **Desktop wallet**, such as MetaNet Desktop: the wallet listening on `localhost:3321`. If your
  wallet asks which sites may connect, allow `http://localhost:8090`.
- **This browser's wallet**: a wallet extension, or a wallet browser such as Hodos or BSV Browser,
  that provides `window.CWI`.

The choice is remembered in this browser; click the identity key in the top bar to switch.

Settings, all from the environment:

| Variable | Default | |
| --- | --- | --- |
| `PORT`, `HOST` | 8090, 127.0.0.1 | |
| `COMMONPLACE_FREE_MB` | 10 | free storage per identity |
| `COMMONPLACE_TOTAL_MB` | 5120 | cap across all identities, so new identities can't run up the bill; storage people buy is added on top |
| `COMMONPLACE_PACK_MB`, `COMMONPLACE_PACK_SATS` | 100, 3000000 | what one purchase adds, and its price |
| `COMMONPLACE_PAYMENTS_STORAGE_URL` | | BRC-100 storage server for the wallet that receives payments; unset turns buying off |
| `CHAIN` | main | |
| `BLOCK_HEADERS_URL` | | block-header service (a Chaintracks server) for checking payments; required when buying is on |
| `COMMONPLACE_DATA_DIR` | `./data` | SQLite file, and the server key if none is given |
| `COMMONPLACE_SERVER_KEY` | | the server key as hex (on Cloud Run, from Secret Manager) |
| `MYSQL_USER` and friends | | use MySQL instead of SQLite: `MYSQL_PASSWORD`, `MYSQL_DATABASE` (`commonplace`), and `CLOUD_SQL_CONNECTION_NAME` or `MYSQL_HOST`/`MYSQL_PORT` |

Buying storage is off unless `COMMONPLACE_PAYMENTS_STORAGE_URL` is set, and then
`BLOCK_HEADERS_URL` is required; the server won't start without it.

`bun run test` uses SQLite; with `MYSQL_USER` set it runs against MySQL instead, and drops and
recreates the tables, so point it at a scratch database.

## Deploy

`scripts/deploy.sh` builds the image and deploys it to Google Cloud Run with MySQL on Cloud SQL.
It reads `GCP_PROJECT` and `CLOUD_SQL_INSTANCE` (required), `REGION`, `SERVICE`, and, to turn
buying on, `PAYMENTS_STORAGE_URL` and `BLOCK_HEADERS_URL`. The one-time setup it expects (database
user, two secrets, a service account) is listed at the top of the script. It also stops Cloud Run
keeping request logs for the service, since those include visitors' IP addresses.

## How it uses the wallet

The app asks the wallet for two things, once per session, through the ordinary BRC-100
interface, so they go through the wallet's own permission rules:

1. `getPublicKey({ identityKey: true })`: who you are. Your boards are stored under this key.
2. `createHmac` under protocol `[2, "commonplace"]`, keyID `v1`, counterparty `self`: the root
   secret for encryption. It derives from your wallet's keys, so it's the same in every session and
   on every device using that wallet, and it never leaves the browser.

Every request to the server is also signed with your identity key through BRC-103/104 mutual
authentication (`AuthFetch` in the browser, `@bsv/auth-express-middleware` on the server). That
costs a few more wallet calls per request (signing, plus checking the server's signature and
HMAC), so expect a busy activity log in wallets that show one. None of it pays anything or puts
anything on-chain.

The one exception is buying storage, which is a BRC-105 payment: `POST /api/storage/buy` answers 402
with the price, `AuthFetch` asks your wallet to pay it (`createAction`, so your wallet's own spending
prompt or budget applies), and sends the request again with the payment attached. The server
(`@bsv/payment-express-middleware`) records the payment in its own wallet and adds the storage.

The receiving wallet is the server's key with its records on a BRC-100 storage server
(`COMMONPLACE_PAYMENTS_STORAGE_URL`). The payer's wallet broadcasts the payment before the server
sees it, so if the server can't record it, the payment is kept in the database (`unrecorded`) and
retried after the next start, and the storage is granted then, instead of the coins being stranded.

## What the server stores

Only opaque blobs: an id, a version number, and AES-256-GCM ciphertext padded to one of a fixed
set of sizes (4 KB, 16 KB, 64 KB, 256 KB, 512 KB, 1 MB, then doubling to 16 MB).

| The server can see | The server can't see |
| --- | --- |
| Your identity key (stored as an HMAC under the server's own secret, so a copy of the database alone doesn't list users) | Note text, board names, links, captions |
| How many blobs you have and their padded sizes | Which blob is a board, the board list or an image |
| When you save, and the IP each request comes from, while handling it | Image contents or file types |
| Whether you bought storage, and how much (under the same hashed identity) | Which payment on the chain was yours (payments go to keys derived per payment, BRC-29) |

How the server is kept from learning more:

- One blob endpoint for everything, always `application/octet-stream`, no file names.
- Blob ids are random, or a keyed hash only your wallet can compute (the board list, deduplicated
  images), never a plain content hash a server could match against known files.
- Each blob's id is bound into its encryption, so the server can't swap one blob for another.
- No request logging, no IP addresses stored, no timestamps stored with blobs.
- Link cards never fetch the page they point to, so no server learns your URLs.

One limit remains: the server also serves the page's JavaScript. A malicious or compromised
server could serve code that reads notes before they're encrypted. That's true of every end-to-end
encrypted web app; running the server yourself, or serving a pinned build, is the answer.

## Data

Locally, `data/blobs.db` (SQLite) holds the blobs; on Cloud Run they're in MySQL (`blobs`, plus a
one-row `totals` table for the total cap). Bought storage is in `allowances` (hashed identity →
extra bytes) and `payments` (txids only, so a payment can't be used twice). `unrecorded` is normally
empty; a row there is a payment waiting to be recorded, and it holds the payer's identity key
because claiming the coins needs it. `data/server-key`, or `COMMONPLACE_SERVER_KEY`, is the
server's own identity key. With buying on it is also the key of the wallet that receives storage
payments, so treat it like any wallet key. Back it up with the database: owner ids are keyed by it,
so losing it orphans every stored blob (users' wallets could still decrypt them) and the payments.

When someone reaches their allowance, or the server reaches its total cap, new writes are
refused and everything already stored stays readable. Only the per-person limit can be lifted by
buying storage.

Saves are versioned: if two tabs or devices edit the same board, the second save is refused and that
tab offers to reload, instead of overwriting.

## Known gaps

- Deleting a card or board leaves its images on the server (no clean-up yet).
- Saving happens half a second after each change; closing the tab within that half second can lose
  the last edit.
- No search yet.

## Bugs and license

Open an issue here, or email hello@utxoengineer.com with what you did, what happened, and which
wallet, browser and device you use. Error messages in the app have a **Report** button that fills
most of that in (no identity key).

MIT. See `LICENSE`.
