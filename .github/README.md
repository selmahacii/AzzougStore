# AzzougStore

Run several online shops from one back office.

**[See a live shop](https://azconfort.azghub.com)**

<img src="assets/poster.svg" width="100%" alt="AzzougStore. Run several online shops from one back office. Each shop has its own look, products and sales pages. Orders from every shop arrive in the same list. The team confirms them, sends them to the carrier and follows them to the door.">

## How it works

1. Each shop has its own look, products and sales pages.
2. Orders from every shop arrive in the same list.
3. The team confirms them, sends them to the carrier and follows them to the door.

## What is inside

- Shop pages and one-product sales pages
- Orders: confirmation, history, detection of similar orders
- Stock, warehouses, suppliers, purchases and returns
- Carrier connections for Algeria (Noest, Yalidine, ZR Express)
- Point of sale, expenses, team pay and visit statistics

<img src="assets/screen.jpg" width="100%" alt="A shop running on AzzougStore">

<sub>A shop running on AzzougStore.</sub>

## Good to know

This is client work. The shop below is public. The back office has no public demo, by the client's choice.

## Run it

```bash
pip install -r requirements.txt
alembic upgrade head
uvicorn app.main:app --reload --port 8000   # API

npm install
npm run dev                                 # website
```

These commands come from the project files. They have not been tested again for this page.

## Built with

Next.js, FastAPI, SQLAlchemy, Alembic, PostgreSQL.

Read more: [Architecture notes](../docs/ARCHITECTURE_MIGRATION.md).

---

Made by [Selma Haci](https://github.com/selmahacii).
