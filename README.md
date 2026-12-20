# Daily Work Report - free hosting on Cloudflare (no installation)

Everything is done in the browser. You need two free accounts: GitHub and Cloudflare.

## A. Put the files on GitHub (5 minutes)
1. Go to https://github.com and create a free account (or sign in).
2. Click **+** (top right) -> **New repository**. Name it `daily-report`, choose **Public**, click **Create repository**.
3. On the new empty repository click **uploading an existing file**.
4. Open the unzipped folder on your computer, select EVERYTHING inside it
   (the `public` folder, the `src` folder, `package.json`, `wrangler.jsonc`, `README.md`)
   and drag it all into the GitHub page. Wait until the upload finishes.
5. Click **Commit changes**.

## B. Publish it on Cloudflare (5 minutes)
1. Open this address in your browser, replacing YOURNAME with your GitHub username:

   https://deploy.workers.cloudflare.com/?url=https://github.com/YOURNAME/daily-report

2. Create a free Cloudflare account (or sign in) and allow it to connect to your GitHub.
3. Follow the screens and press **Deploy**. Cloudflare creates the free database for you.
4. When it finishes it shows your site link, like  https://daily-report.something.workers.dev
   This link is fixed and free. Send it to your team.

## C. First use
1. Open the link. The first screen is "First-time setup": create the administrator account (this is you).
2. After signing in, press **Users** (top bar) to add your colleagues:
   - writer  = fills in reports
   - viewer  = managers, read only
   - admin   = everything, including opening locked days
3. Give each person their username and password.

## D. Photos and videos (optional)
Photos and videos need Cloudflare R2 storage. Cloudflare may ask you to add a payment card to turn R2 on
(the free allowance is 10 GB; you are only charged beyond it). Reports work fully without it.
To turn it on: in your GitHub repository open `wrangler.jsonc`, click the pencil icon, and replace the content with:

{
  "name": "daily-report",
  "main": "src/worker.js",
  "compatibility_date": "2026-01-01",
  "assets": {
    "directory": "./public",
    "binding": "ASSETS",
    "html_handling": "none",
    "run_worker_first": ["/", "/index.html", "/api/*", "/uploads/*", "/_blob/*"]
  },
  "d1_databases": [ { "binding": "DB", "database_name": "daily-report-db" } ],
  "r2_buckets": [ { "binding": "MEDIA", "bucket_name": "daily-report-media" } ]
}

Click **Commit changes**. Cloudflare publishes the update by itself. If it fails because R2 is not enabled,
put the previous content back.

## Free limits (Cloudflare Workers Free plan)
- About 100,000 requests per day. The page checks for updates every 12 seconds while open, so roughly
  20-25 people using it all day is the comfortable limit.
- Database: 5 GB total. Reports are tiny, so this lasts for years.
- Videos up to 90 MB each. Photos are shrunk automatically.
- If a daily limit is reached, the site pauses until midnight UTC and your data is NOT lost.

## Notes
- Your reports are stored in Cloudflare's database, not on any computer, so they are not deleted.
- To change the design or sections later, edit the files on GitHub; Cloudflare republishes automatically.
- Passwords are stored hashed. Use strong passwords: the link is public on the internet.
