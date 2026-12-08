# Brasshouse backend

Next.js and TypeScript API for the storefront and admin. The backend owns product listings, stock, uploaded photos, admin sessions, and cash-on-delivery orders.

Use Node.js 22.18 or later. From this repository, run `npm ci`, copy `.env.example` to `.env.local`, and set `MONGODB_URI`. Generate the admin password hash below. Run `npm run dev` to start the API at `http://127.0.0.1:4000`. The public `GET /api/products` endpoint returns the catalog.

MongoDB stores the catalog, custom categories and subcategories, photo URLs, orders, and admin sessions. Orders include an optional delivery pin if the customer chooses to share one. The backend uses `MONGODB_DB` if set, then the database name from the URI, then `brasshouse`. Use a replica set or sharded cluster, such as Atlas, so order and stock updates can run in transactions. The connection user needs read and write access to this database. The first request seeds the four sample listings if the catalog is empty. Keep `.env.local` private and back up the MongoDB database.

New product photos are validated and resized to WebP. Photos and MP4 or WebM product videos upload server-side to Cloudinary. Configure `CLOUDINARY_URL` or `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET` in the backend environment. The shorter names `CLOUD_NAME`, `API_KEY`, and `API_SECRET` also work. The product record stores the ordered gallery’s HTTPS URLs, cover photo, and optional Featured position. Photos from earlier MongoDB uploads keep working through the existing product photo route.

Run `npm run build` for production, then serve it with Next.js. Configure the storefront and admin to proxy their respective API paths to this service. Production admin session cookies require HTTPS.

Set the exact storefront and admin origins in the backend’s private environment. Use the browser URL’s scheme, hostname, and optional port.

```dotenv
FRONTEND_URL=https://shop.example.com
ADMIN_URL=https://admin.example.com
```

The backend uses `FRONTEND_URL` for checkout and delivery address lookup, and `ADMIN_URL` for `/api/admin/*`. Both origins can read shared endpoints such as categories, product photos, and health. Matching browser origins receive CORS headers and can preflight `Content-Type` requests. Leaving the origin settings blank supports local development through the apps' same-origin proxies. Set `BACKEND_URL=https://api.jharavi.in` in the Production environment of each Vercel project so its same-origin proxy connects to the backend. Keep admin sign-in through that proxy so the browser can use the admin session cookie. Keep MongoDB and Cloudinary credentials and the initial admin password hash in the backend environment.

If **Use my location** or checkout reports that the request must come from the configured Brasshouse app, compare `FRONTEND_URL` with the storefront’s scheme, hostname, and port in the browser. If the backend intentionally serves more than one storefront URL, list each origin in `FRONTEND_URL` separated by commas. For a local backend serving the storefront at `http://127.0.0.1:3000`, use that exact origin. Restart the backend after changing its environment.

Set `GEOAPIFY_API_KEY` in the backend environment to enable checkout address suggestions. The backend receives coordinates from shoppers who share their device location and looks up available street, city, state, and PIN information. Customers review and complete the delivery address before they order.

The HTTP handlers are in `app/api/[...path]/route.ts` and the server contract is in `src/contracts.ts`. Coordinate API changes with both clients.

## Admin credentials and API protection

Install dependencies before generating a hash. Choose a long, unique password and enter it with hidden input. On the EC2 server from the backend repository, use Bash.

```bash
read -rsp 'Admin password: ' brasshouse_password
printf '\n'
printf '%s' "$brasshouse_password" | npm run --silent hash-admin-password
unset brasshouse_password
```

For PowerShell 7, run this from the backend repository.

```powershell
Read-Host 'Admin password' -MaskInput | npm.cmd run --silent hash-admin-password
```

Copy the resulting `ADMIN_PASSWORD_HASH=…` line to `.env` on EC2 or `.env.local` for local development. The value is a base64url-encoded Argon2id hash. Remove the old `ADMIN_PASSWORD` entry and clear it from the PM2 process environment if it was previously exported there. Restart the backend after updating its environment. Sign in with the password you entered.

Once signed in, use **Security → Change password**. Enter the current password and a new password of 15 to 300 characters. The change takes effect immediately and signs out all admin sessions. The new hash is stored in MongoDB in the `admin_credentials` collection under `_id: "admin"`. The saved hash takes precedence over `ADMIN_PASSWORD_HASH`. To recover access after a password has been changed in the app, generate a new Argon2id hash using the command above and replace the `passwordHash` field of that document with the encoded value using your authorized MongoDB administration tools.

The API checks `X-Brasshouse-CSRF` on admin writes and checks each admin action against a live session except initial sign-in. Opaque session tokens expire after eight hours and are stored as digests in MongoDB. Production cookies use `HttpOnly`, `Secure`, and `SameSite=Strict`. Sign-in and password changes have separate rate limits.

The backend limits login, checkout, address lookups, uploads, admin operations, and shared reads. The login policy permits 10 attempts per trusted client IP and 60 total per 15 minutes, per running worker. Limited requests return `429` with `Retry-After`. Body limits are enforced as requests are read, including uploads without a `Content-Length` header.

To enable the per-IP limits on EC2, add `proxy_set_header X-Brasshouse-Client-IP $remote_addr;` to the HTTPS API server block in `/etc/nginx/sites-available/brasshouse-backend`, alongside the other `proxy_set_header` directives. Keep port 4000 bound to loopback. Run `sudo nginx -t && sudo systemctl reload nginx`, then set `TRUST_NGINX_CLIENT_IP=true` in the backend `.env` and restart PM2. When an upstream proxy connects to Nginx, its address can be shared by multiple shoppers. Request counters are in memory and reset on process restart.

## Health check

`GET /api/health` returns HTTP `200` with `{"status":"ok","database":"connected"}` after the backend successfully pings MongoDB. It returns HTTP `503` with `{"status":"unavailable","database":"unavailable"}` if MongoDB is unavailable or unconfigured. Responses are served without caching or credentials.

```bash
curl -i http://127.0.0.1:4000/api/health
curl -i https://api.jharavi.in/api/health
```

## Public API on Ubuntu

Keep the PM2 backend listening on `127.0.0.1:4000`. Point the API hostname’s DNS A record to the server’s public IP and allow inbound TCP ports 80 and 443 in the EC2 security group. Then run this on the server from the backend repository, using the full hostname:

```bash
bash scripts/setup-nginx.sh api.jharavi.in
```

The script checks the local catalog, configures the Nginx reverse proxy, and uses Certbot for HTTPS and the HTTP redirect. Follow Certbot’s prompts on first use. Once `https://api.jharavi.in/api/products` returns the catalog, set `BACKEND_URL=https://api.jharavi.in` in both Vercel projects.
