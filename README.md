# Commonplace

A private canvas for what you're learning. Pull in links, screenshots and notes about a topic,
arrange them on movable, resizable cards, and keep a board per subject: a commonplace book for the
web. It works with any BRC-100 wallet, and the server never sees what you collect.

## Using it

- **Notes:** double-click anywhere, or **+ Note**. While writing, a toolbar does bold, italic,
  headings, bulleted, numbered and check lists, and links (⌘B, ⌘I, ⌘K too); lists carry on when you
  press Enter. Notes are stored as Markdown, so typing it works as well, but nobody has to. Notes
  show formatted until you click to edit; tick checklist items in place.
- **Sections:** **+ Frame** makes a labelled, coloured area. Drag cards into it. Drag the frame by its
  name or any empty part of it, and the cards inside come along. Double-click the label to rename it; the dot changes its colour. **Sections**
  (bottom left) lists a board's frames and glides to the one you pick.
- **Links and videos:** paste a link onto the canvas, drag one in from another tab, or use the
  box at the top, which says what it will make and has an **Add** button. YouTube and Vimeo links
  become video cards that play in place. Nothing is loaded from the video site until you press play
  (no thumbnails), and then it gets only this site's address as the referrer, not the page.
- **Images:** paste, drop, or **+ Image**. They're made smaller before they're encrypted (at most
  2000 px on the long side, saved as WebP, or JPEG where the browser can't write WebP), so a
  Retina screenshot takes a few hundred KB, not a few MB. GIFs and SVGs are kept as they are.
- **Storage:** the **Storage** button shows what you've used. Everyone gets 10 MB free. If you
  fill it, you can add more from the same panel, paid in sats from your wallet (depending on its
  settings it may ask first or pay automatically, and some wallets add their own fee).
  What you buy is yours to keep: nothing renews. When you're full, everything already stored stays
  readable; only new saves wait.
- **Light or dark:** the moon/sun button at the top right. It follows your system until you pick.
- **Move around:** drag the background outside any frame, or scroll with two fingers, to pan; pinch, or ⌘/Ctrl-scroll, to zoom. **Fit** shows
  everything; the map in the corner shows where you are (click it to jump).
- **?** at the top right lists all of this; it opens by itself on a first visit.
- **Bugs:** email hello@utxoengineer.com. Error messages have a **Report** button that opens an email with the error, wallet type and browser filled in (no identity key).

## Run it

```sh
bun install
bun run start          # builds the page and serves http://127.0.0.1:8090
bun run test           # unit tests, then end-to-end against a scratch server with throwaway wallets
bun run test:ui        # the UI in headless Chrome, with a throwaway in-page wallet
```

Open `http://localhost:8090` and choose a wallet:

- **Desktop wallet** (Vela, MetaNet Desktop): the wallet on `localhost:3321`. In Vela, add
  `http://localhost:8090` under App Access first.
- **This browser's wallet**: a wallet extension or a wallet browser that provides `window.CWI`.

The choice is remembered in this browser; click the identity key in the top bar to switch.

Settings:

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

`bun run test` uses SQLite; with `MYSQL_USER` set it runs against MySQL instead, and drops and
recreates the tables, so point it at a scratch database.

## How it uses the wallet

Two calls per session, through the ordinary BRC-100 interface, so they go through the wallet's own
permission rules and show up in its activity log:

1. `getPublicKey({ identityKey: true })`: who you are. Your boards are stored under this key.
2. `createHmac` under protocol `[2, "commonplace"]`, keyID `v1`, counterparty `self`: the root
   secret for encryption. It derives from your wallet's keys, so it's the same in every session and
   on every device using that wallet, and it never leaves the browser.

Every request to the server is signed with your identity key through BRC-103/104 mutual
authentication (`AuthFetch` in the browser, `@bsv/auth-express-middleware` on the server). Using
Commonplace pays nothing and puts nothing on-chain.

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

Choices behind that:

- One blob endpoint for everything, always `application/octet-stream`, no file names.
- Blob ids are random, or a keyed hash only your wallet can compute (the board list, deduplicated
  images), never a plain content hash a server could match against known files.
- Each blob's id is bound into its encryption, so the server can't swap one blob for another.
- No request logging, no IP addresses stored, no timestamps stored with blobs.
- Link cards never fetch the page they point to, so no server learns your URLs.

The limit of all this: the server also serves the page's JavaScript. A malicious or compromised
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
