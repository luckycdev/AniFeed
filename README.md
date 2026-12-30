<img src="public/logo.png" alt="AniFeed logo" width="150">

# AniFeed

An AniList home feed made for liking and reading a lot of posts quickly.

- Following, Global, or messages people leave on profiles
- Filter by list progress or text statuses
- Search a user to see only their posts and follow them, with suggestions from people AniFeed has already seen
- Load up to 1000 posts at a time, in a list, a collage, or a grid
- Check for new posts without reloading the ones you already have
- Big like buttons, and you can read, like, and write replies, with a preview while you type
- AniList markdown, with cards for anime and manga links, and YouTube videos you can play
- Shows how many API requests you have left and when they reset, click it for a log of every request
- Optional ratings when someone finishes or drops something

## Setup

You need [Node.js](https://nodejs.org) 20.12 or newer. There are no packages to install.

1. Download the code

   ```
   git clone https://github.com/luckycdev/AniFeed.git
   cd AniFeed
   ```

2. Start it with `node server.js`
3. Open http://localhost:4321
4. Go to [AniList developer settings](https://anilist.co/settings/developer) and click "Create New Client". Set the redirect URL to `http://localhost:4321/`
5. Paste the client ID into AniFeed and click Log in. You don't need the client secret

### Settings

Copy `.env.example` to `.env`, change what you need, then restart the server. It works without a `.env` too.

| Setting | What it does |
| --- | --- |
| `PORT` | Port the site runs on, 4321 by default |
| `HOST` | `localhost` by default, so only your computer can open it. Use `0.0.0.0` to let others connect |
| `CLIENT_ID` | Your AniList client ID. If it's set, people only have to click Log in |
| `SITE_URL` | Address of your site, `anifeed.luckyc.dev` by default. Used when the link is posted on Discord |

If you change the port, change the redirect URL in your AniList client to match, like `http://localhost:1234/`, and log in again.

## Hosting it publicly

1. Create an AniList client with the redirect URL set to the exact address of your site, like `https://example.com/`
2. Put its client ID in `.env` as `CLIENT_ID`. Never put the client secret in there
3. Run `node server.js` and point your web server (nginx, Caddy, etc.) at the port, with https

It's only plain files, so you can also host just the `public` folder without Node. In that case put the client ID in `public/config.js` and your address in `public/index.html`. Without Node, links to someone's page are `#user/name` instead of `/user/name`, and their name won't show in link embeds.

Visitors then only have to click Log in.

## Good to know

- Your browser talks to AniList directly. Your login is only saved in your browser
- AniList limits how many requests you can make per minute (30 right now). A like, a reply, or opening replies is 1 request. Loading posts is 1 for every 50
- If you hit the limit, AniFeed tells you how long to wait, and your likes send by themselves after that. A like that fails never shows as liked

Uses [marked](https://github.com/markedjs/marked) and [DOMPurify](https://github.com/cure53/DOMPurify), both are in `public/lib`.

## License

[MIT](LICENSE)
