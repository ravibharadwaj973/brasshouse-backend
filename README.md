# Brasshouse backend

Next.js and TypeScript API for the storefront and admin. The backend owns product listings, stock, uploaded photos, admin sessions, and cash-on-delivery orders.

Use Node.js 22.18 or later. From this repository, run `npm ci`, copy `.env.example` to `.env.local`, and set a long random `ADMIN_PASSWORD`. Run `npm run dev` to start the API at `http://127.0.0.1:4000`. The public `GET /api/products` endpoint returns the catalog.

SQLite uses `.pitalhouse/store.sqlite` by default. Set `PITALHOUSE_DB_PATH` to put it elsewhere. Keep the database on persistent storage and back it up, since it also contains uploaded photos. The first launch of a new database seeds a sample catalog.

Run `npm run build` for production, then serve it with Next.js. Configure the storefront and admin to proxy their respective API paths to this service. Protect the admin endpoint with access controls and login rate limiting for public hosting. Set `ADMIN_SECURE_COOKIE=true` when the admin uses HTTPS through a TLS-terminating proxy.

The HTTP handlers are in `app/api/[...path]/route.ts` and the server contract is in `src/contracts.ts`. Coordinate API changes with both clients.
