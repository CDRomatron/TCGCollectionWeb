# TCG Collection

A self-hosted website for organising a physical trading card collection: which cards you own, how many,
in which printing, and where each one physically lives (bulk boxes, binders, decks, …).

Card data comes from [TCGdex](https://tcgdex.dev) (Pokémon TCG). The app is built so other games
(Magic: The Gathering, Yu-Gi-Oh!, …) can be added as extra data providers.

## Running with Docker Compose

```sh
cp .env.example .env      # optional: set ADMIN_PASSWORD, port, language
docker compose up -d --build
```

Open `http://<server>:3000` and sign in as the administrator.

- If `ADMIN_PASSWORD` is set, that is the first-run admin password.
- If it is blank, a random password is generated and printed **once** in the logs:
  `docker compose logs tcg-collection | grep "admin password"`

Change it afterwards from the **Account** page. The admin settings only apply when no administrator exists yet.

Data is stored in a SQLite database in the `tcg-data` Docker volume (`/data/collection.db` inside the container).
Back it up by copying that file while the container is stopped, or with `sqlite3 collection.db ".backup backup.db"`.

## Running without Docker

Requires Node.js 24+.

```sh
npm install
ADMIN_PASSWORD=change-me-please npm start
```

The database is written to `./data/`.

## Configuration

| Variable          | Default                       | Purpose                                                        |
| ----------------- | ----------------------------- | -------------------------------------------------------------- |
| `PORT`            | `3000`                        | Port the server listens on (inside the container)              |
| `HOST_PORT`       | `3000`                        | Compose only: port published on the host                       |
| `DATA_DIR`        | `./data` (`/data` in Docker)  | Where the SQLite database lives                                |
| `ADMIN_USERNAME`  | `admin`                       | First-run admin username                                       |
| `ADMIN_PASSWORD`  | *(random, printed in logs)*   | First-run admin password (min. 8 characters)                   |
| `ADMIN_RESET_PASSWORD` | `false`                  | `true` forces the admin password to `ADMIN_PASSWORD` on every start (testing / lost password; short passwords allowed) |
| `TCGDEX_LANG`     | `en`                          | Card data language (`en`, `fr`, `de`, `es`, `it`, `pt`, …)     |
| `SESSION_DAYS`    | `30`                          | How long a sign-in lasts                                       |
| `COOKIE_SECURE`   | `false`                       | Set `true` when served over HTTPS                              |
| `TRUST_PROXY`     | `false`                       | Set `true` / hop count when behind a reverse proxy             |

## Concepts

- **Users** – each user has their own private storage areas. Only the administrator can create users
  (on the **Admin** page). Administrators cannot see other users' storage either.
- **Storage areas** – physical locations you define (type: bulk box, binder or other). Areas of type **Deck** are
  created automatically with a deck and hold the physical cards in that deck.
- **Decks** – a deck *list* (not physical cards). Cards can be added one at a time or pasted in the standard export
  format (`Pokémon: 20` / `4 Slowpoke SCR 57` …). Pokémon rules: at most 4 cards with the same name (Basic Energy is
  unlimited). **Build deck from collection** previews, then moves, matching ungraded cards from non-deck storage areas
  into the deck's storage area: a Pokémon line needs the same name *and set*; Trainer and Energy lines only need the
  same name. A deck can only be deleted once its storage area is empty.
- **Cards** – identified by game + card id. Every card belongs to exactly one **set**; cards with the same name in
  different sets are different cards.
- **Printings** – the variant of a card (normal, reverse holo, holo, 1st edition, stamped, …), as defined by the data
  provider. Each storage area records a quantity per card *per printing*.
- **Graded cards** – a card can be marked as graded with a grading company and certification number. Each slab is
  recorded individually (quantity 1), and the cert number links to the company's online lookup. Grading companies
  (PSA, BGS, CGC and Ace to start with) are managed by the administrator on the **Admin** page; in a lookup link,
  `{cert}` is replaced by the certification number.

## Project layout

```
src/
  server.js            Express app, security headers, page routes
  config.js            Environment configuration
  db.js                SQLite (node:sqlite) connection + migrations
  auth.js              Password hashing, sessions, admin bootstrap
  grading.js           Grading companies and cert lookup links
  collection.js        Shared helpers: card snapshots, moving copies between storage areas
  routes/              JSON API: auth, admin, storage, decks, games (catalog)
  games/
    index.js           Game registry + provider interface
    names.js           Card-name normalisation for comparisons
    pokemon-tcgdex.js  Pokémon provider backed by TCGdex, incl. deck rules and deck-list parsing
public/
  pages/               HTML pages
  static/              CSS and page scripts (no framework, no image assets)
```

### Adding another game

1. Create `src/games/<game>.js` exporting `{ id, name, source, listSets, searchCards, getCard }`
   (see the shapes documented in `src/games/index.js`). For deck support also export a `deck` object with that game's
   rules (`maxCopies`, `deckSize`, `sections`, `describeCard`, `physicalKeys`, `parseList`, `resolveLine`,
   `formatList`); see the Pokémon provider for an example.
2. Register it in the `games` array in `src/games/index.js`.
3. If its images come from a new host, add that host to `img-src` in the Content-Security-Policy in `src/server.js`.

The add-cards page shows a game picker automatically once more than one game is registered.

## API overview

All endpoints are under `/api` and use JSON. State-changing requests must send `Content-Type: application/json`.

| Method & path                                 | Description                                   |
| --------------------------------------------- | --------------------------------------------- |
| `POST /auth/login` · `POST /auth/logout`      | Sign in / out (session cookie)                |
| `GET /auth/me` · `POST /auth/password`        | Current user · change own password            |
| `GET/POST /admin/users` · `DELETE /admin/users/:id` | User management (admin only)            |
| `GET/POST /admin/grading-companies` · `PATCH/DELETE /admin/grading-companies/:id` | Grading companies (admin only) |
| `GET /grading-companies`                      | Grading companies (any signed-in user)        |
| `GET/POST /storage`                           | List / create own storage areas               |
| `GET/PATCH/DELETE /storage/:id`               | One storage area                              |
| `GET/POST /storage/:id/cards`                 | Contents / add cards (`game, cardId, printingId, quantity`, or `graded, gradingCompanyId, certNumber`) |
| `PATCH/DELETE /storage/:id/cards/:entryId`    | Change quantity (0 removes) / remove          |
| `POST /storage/:id/cards/:entryId/move`       | Move copies to another of your storage areas (`toStorageId, quantity`) |
| `GET /collection`                             | Every card in all of your storage areas, with its storage area |
| `GET/POST /decks` · `GET/PATCH/DELETE /decks/:id` | Decks (creating one also creates its Deck storage area) |
| `POST /decks/:id/cards` · `PATCH/DELETE /decks/:id/cards/:lineId` | Edit the deck list (`cardId, quantity`) |
| `POST /decks/:id/import`                      | Import pasted list (`text, replace`); all-or-nothing, returns `problems` |
| `GET /decks/:id/export`                       | Deck list as text                             |
| `POST /decks/:id/build`                       | Build from collection (`dryRun: true` previews) |
| `GET /games`                                  | Supported games                               |
| `GET /games/:game/sets`                       | Sets, grouped by series                       |
| `GET /games/:game/cards?q=&set=&page=`        | Search cards                                  |
| `GET /games/:game/cards/:cardId`              | Card detail incl. printings                   |

## Before going public

The app already uses hashed passwords (scrypt), HTTP-only session cookies, CSRF protection, a strict CSP, per-user
data scoping and sign-in rate limiting. For an internet-facing deployment you should also:

- put it behind HTTPS (reverse proxy) and set `COOKIE_SECURE=true` and `TRUST_PROXY`,
- consider moving the in-memory login rate limiter and catalog cache to shared storage if you run several instances,
- review TCGdex's terms and rate limits for your expected traffic.
