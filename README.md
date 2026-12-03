# TCG Collection

A self-hosted website for organising a physical trading card collection: which cards you own, how many,
in which printing, and where each one physically lives (bulk boxes, binders, decks, …).

Supported games, picked from the dropdown next to the site name:

- **Pokémon TCG**, with card data from [TCGdex](https://tcgdex.dev)
- **Magic: The Gathering**, with card data from [Scryfall](https://scryfall.com/docs/api) (paper printings only)

Other games (Yu-Gi-Oh!, …) can be added as extra data providers.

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
| `TCGDEX_LANG`     | `en`                          | Language Pokémon cards are searched and named in (`en`, `fr`, `de`, …); a card's printed language is chosen per copy |
| `SESSION_DAYS`    | `30`                          | How long a sign-in lasts                                       |
| `COOKIE_SECURE`   | `false`                       | Set `true` when served over HTTPS                              |
| `TRUST_PROXY`     | `false`                       | Set `true` / hop count when behind a reverse proxy             |

## Concepts

- **Games** – storage areas, decks and the full collection belong to one game. The dropdown in the header switches
  game (remembered per user); opening another game's storage area or deck switches to that game.
- **Users** – each user has their own private storage areas. Only the administrator can create users
  (on the **Admin** page). Administrators cannot see other users' storage either.
- **Storage areas** – physical locations you define (type: bulk box, binder or other). Areas of type **Deck** are
  created automatically with a deck and hold the physical cards in that deck.
- **Decks** – a deck *list* (not physical cards). Cards can be added one at a time or pasted in the standard export
  format (`Pokémon: 20` / `4 Slowpoke SCR 57` …). Pokémon rules: at most 4 cards with the same name (Basic Energy is
  unlimited). **Build deck from collection** previews, then moves, matching ungraded cards from non-deck storage areas
  into the deck's storage area: a Pokémon line needs the same name *and set*; Trainer and Energy lines only need the
  same name. A deck can only be deleted once its storage area is empty.
- **Magic decks** – paste Arena (`Deck` / `Sideboard` headings, `4 Lightning Bolt (M10) 146`) or MTGO format
  (`4 Lightning Bolt`, sideboard after a blank line or `SB:`). Constructed rules: at least 60 main-deck cards and at
  most 4 of a name across main deck and sideboard. Basic lands and "any number" cards (Relentless Rats, …) are
  unlimited, and cards with their own limit (Seven Dwarves) use it. Any printing counts, so Build deck only needs the
  same name. On the deck page the main deck is shown by card type: Commander, Planeswalkers, Creatures, Instants,
  Sorceries, Artifacts, Enchantments, Battles, Lands (then Other), Sideboard; empty groups are hidden. When the
  deck's format needs a commander and none is set, cards that can lead it (legendary creatures, or cards that say
  they can be your commander; planeswalkers in Oathbreaker and Brawl) get a **Make commander** button, which moves
  one copy into the Commander section.
- **Deck formats** – a deck can be given a format (when creating it, or from the **Format** dropdown on the deck
  page). The deck is then checked against it and a banner at the top lists everything that makes it not legal;
  offending cards are flagged in the list, and deck tiles show **Not legal**. These are warnings: cards can still be
  added. Without a format only the deck size is noted.
  - Magic: every format Scryfall reports legality for (Standard, Pioneer, Modern, Legacy, Vintage, Pauper,
    Commander, Oathbreaker, Brawl, …; Arena-only formats are marked). Checks: banned / not legal cards, restricted
    cards (1 copy), copy limit (4, or 1 in singleton formats; basic lands and "any number" cards are exempt), deck
    size (60+ with at most 15 in the sideboard; 100 exactly for Commander, …), and for commander formats the
    commander (a legendary creature, or a card that says it can be your commander; two for Partner) and that every
    card fits its colour identity. Oathbreaker needs one planeswalker and one signature spell in the Commander section.
  - Pokémon: Standard and Expanded, from TCGdex's per-card legality. Checks: cards not legal in the format, exactly
    60 cards, at most 4 of a name, 1 ACE SPEC card and 1 Radiant Pokémon. Basic Energy is always legal, and an
    older Trainer or Energy print is legal when a print with the same name is (reprints). Pokémon are checked by the
    printing in the list.
  - Legality (bans, rotation) is read from the data provider when a deck is opened and re-read once a day; if the
    provider is unavailable the last known legality is used, and cards never checked are listed as unknown.
- **Importing a storage area** – **Import list** on a storage area reads a `.txt` file (or pasted text) exported
  from another app, one card per line. Magic: `2 Elixir (FIN) 256`, with `*F*` after foils and `*E*` after etched
  foils; the set and collector number pick the exact printing (cards are looked up 75 at a time). Pokémon:
  `4 Slowpoke SCR 57`, added as the card's first printing. Cards are added in their default language (English when
  available).
- **ManaBox CSV (Magic)** – the same button accepts a ManaBox collection export (`.csv`; comma, semicolon or tab
  separated). Used columns: Quantity, Scryfall ID (exact printing; falls back to Set code + Collector number),
  Foil (`normal` / `foil` / `etched`) and Language (Scryfall codes, or locales such as `zh_CN` / `zh_TW` for
  Simplified / Traditional Chinese and `pt_BR`). A non-English copy is filed under its English printing with the
  language recorded, like cards added by hand. Condition, prices, misprint/altered/signed/proxy flags and dates are
  not stored. All-or-nothing: if a line cannot be read, or its set/number is a different card, nothing is imported
  and every problem is listed. Optionally replaces the storage area's current contents. Up to 5,000 lines / 1 MB.
- **Grouping** – a storage area and the full collection can be grouped by **Set**, **Card type** or **Colour**
  (the choice is remembered in the browser; the sort applies within each group). Click a group's heading to
  collapse or expand it, or use **Collapse all** / **Expand all**; collapsed groups are remembered per grouping
  in the browser. Set headings show completion, e.g. `55 / 120`: how many different cards of that set are on the
  page (any printing, language or grading counts once, the filter is ignored) out of the set's card count as the
  data provider lists it (Pokémon: including secret rares; Magic: every collector number in the set). Magic: card type is the first of
  Creature, Planeswalker, Battle, Land, Instant, Sorcery, Artifact, Enchantment on the card's front face (an
  artifact creature is a Creature; a modal double-faced spell with a land back is the spell); colour is the front
  face's colour: White, Blue, Black, Red, Green, Multicolour or Colourless. Pokémon: card type is Pokémon,
  Supporter, Item, Pokémon Tool, Stadium or Energy; colour is the Pokémon's type (Grass … Dragon, Colourless), or
  Multi-Type when it has several; Trainers and special Energy are Not typed, and basic Energy has its own type.
  Groups are saved with each card; cards saved by an older version are filled in by a background job at start-up
  (batched, pausing between batches and backing off when the provider asks), and show as "Not known yet" until then.
- **Cards** – identified by game + card id. Every card belongs to exactly one **set**; cards with the same name in
  different sets are different cards.
- **Printings** – the variant of a card (normal, reverse holo, holo, 1st edition, stamped, …; for Magic: non-foil,
  foil, etched), as defined by the data provider.
- **Languages** – each copy records the language it is printed in. Only the languages the data provider lists for
  that card are offered, with English as the default when the card exists in English. Pokémon: a language counts when
  TCGdex's copy of the set in that language includes the card. Magic: the languages Scryfall has for that set and
  collector number. Copies in different languages are kept apart, and are shown with that language's name and
  image where the provider has them. Each storage area records a quantity per card *per printing*.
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
    mtg-scryfall.js    Magic provider backed by Scryfall (rate-limited; backs off on HTTP 429), incl. deck rules
public/
  pages/               HTML pages
  static/              CSS and page scripts (no framework, no image assets)
```

### Adding another game

1. Create `src/games/<game>.js` exporting `{ id, name, source, imageHosts, listSets, searchCards, getCard }`
   (see the shapes documented in `src/games/index.js`). `imageHosts` are added to the Content-Security-Policy.
   For deck support also export a `deck` object with that game's rules (`maxCopies`, `deckSize`, `sections`,
   `describeCard`, `physicalKeys`, `parseList`, `resolveLine`, `formatList`, plus optional texts and `limitFor`);
   see the Pokémon and Magic providers for examples. For formats add `deck.formats` (with each format's deck
   size, size rule and copy limit), `deck.deckFacts(cardIds)` (legality per format) and optionally
   `deck.formatChecks(format, lines)` for game-specific rules. For grouping, add `typeGroup` / `colourGroup` to the card
   detail, export `groupings: { type: [...], colour: [...] }` (the order groups are shown in) and
   `describeGroups(cardIds)` (used to fill in cards saved before).
2. Register it in the `games` array in `src/games/index.js`. It then appears in the header's game dropdown.

## API overview

All endpoints are under `/api` and use JSON. State-changing requests must send `Content-Type: application/json`.
Lists of storage areas, decks and the collection are for the user's selected game unless `?game=` is given.

| Method & path                                 | Description                                   |
| --------------------------------------------- | --------------------------------------------- |
| `POST /auth/login` · `POST /auth/logout`      | Sign in / out (session cookie)                |
| `GET /auth/me` · `POST /auth/password`        | Current user (incl. selected `game`) · change own password |
| `POST /auth/game`                             | Switch the selected game (`game`)             |
| `GET/POST /admin/users` · `DELETE /admin/users/:id` | User management (admin only)            |
| `GET/POST /admin/grading-companies` · `PATCH/DELETE /admin/grading-companies/:id` | Grading companies (admin only) |
| `GET /grading-companies`                      | Grading companies (any signed-in user)        |
| `GET/POST /storage`                           | List / create own storage areas               |
| `GET/PATCH/DELETE /storage/:id`               | One storage area                              |
| `GET/POST /storage/:id/cards`                 | Contents / add cards (`cardId, printingId, language, quantity`, or `graded, gradingCompanyId, certNumber`) |
| `PATCH/DELETE /storage/:id/cards/:entryId`    | Change quantity (0 removes) / remove          |
| `POST /storage/:id/cards/:entryId/move`       | Move copies to another of your storage areas (`toStorageId, quantity`) |
| `GET/POST /storage/:id/import`                | Import format help · import a text list (`text, replace`); all-or-nothing, returns `problems` |
| `GET /collection`                             | Every card in all of your storage areas, with its storage area |
| `GET/POST /decks` · `GET/PATCH/DELETE /decks/:id` | Decks (creating one also creates its Deck storage area); `name`, `format` (empty for none). A deck's detail includes `check.problems` and per-line `issues` |
| `POST /decks/:id/cards` · `PATCH/DELETE /decks/:id/cards/:lineId` | Edit the deck list (`cardId, quantity`, Magic: `section`) |
| `POST /decks/:id/cards/:lineId/move`         | Move copies to another section (`section`, optional `quantity`; Magic) |
| `POST /decks/:id/import`                      | Import pasted list (`text, replace`); all-or-nothing, returns `problems` |
| `GET /decks/:id/export`                       | Deck list as text                             |
| `POST /decks/:id/build`                       | Build from collection (`dryRun: true` previews) |
| `GET /games`                                  | Supported games                               |
| `GET /games/:game/sets`                       | Sets, grouped by series                       |
| `GET /games/:game/cards?q=&set=&page=`        | Search cards                                  |
| `GET /games/:game/cards/:cardId`              | Card detail incl. printings and languages     |

## Data provider rules

The app follows the published usage rules of its data sources:

- **Scryfall** ([API docs](https://scryfall.com/docs/api), [rate limits](https://scryfall.com/docs/api/rate-limits)):
  sends an app `User-Agent` and `Accept` header; at most 2 requests/second to search, named, random and collection
  (500 ms apart) and 10/second to everything else; on HTTP 429 every request pauses for `Retry-After` before one
  retry; responses are cached for 24 hours. Card images are shown whole and unaltered (no cropping, overlays,
  filters or watermarks; badges sit above the image), the data is not paywalled, and Scryfall is not presented as
  endorsing the app.
- **TCGdex** ([FAQ](https://tcgdex.dev/faq), [assets](https://tcgdex.dev/assets)): no published hard limit but asks
  clients to be considerate and cache, so at most 4 requests run at once, a 429 is honoured the same way, responses
  are cached for 24 hours, and images use the recommended WebP `low`/`high` sizes.

Caches are in memory, so they start empty after a restart.

## Before going public

The app already uses hashed passwords (scrypt), HTTP-only session cookies, CSRF protection, a strict CSP, per-user
data scoping and sign-in rate limiting. For an internet-facing deployment you should also:

- put it behind HTTPS (reverse proxy) and set `COOKIE_SECURE=true` and `TRUST_PROXY`,
- consider moving the in-memory login rate limiter and catalog cache to shared storage if you run several instances,
- review TCGdex's and Scryfall's terms and rate limits for your expected traffic (for heavy Magic use, Scryfall
  recommends its bulk data downloads over many API calls).
