# FitCoach

A workout tracker that works offline and installs on your phone. Connect the optional server to sync devices, get notifications and train from ChatGPT or Claude.

**[Open the app](https://okanakdemirr.github.io/fitness-coach/)**. On iPhone, open it in Safari and choose Share > Add to Home Screen.

## Features

- **Workouts:** plans that repeat on chosen weekdays, 81 built-in exercises plus your own, and your last numbers next to every set
- **Timers:** rest, countdown, intervals and stopwatch
- **Progress:** history, streaks, personal records, charts, muscle map and body weight
- **Your data:** stored on the device, with JSON export and import

With the server:

- **Sync** between devices
- **Notifications** when a rest ends, and for reminders such as meals
- **ChatGPT and Claude** can start workouts, log sets, edit and schedule plans, and read your history over MCP
- **Garmin watch (optional):** ask them about your sleep, heart rate, HRV and recovery, and add strength workouts you only recorded on the watch

## Development

The app needs Node.js 20.19 or newer.

```bash
npm install
npm run dev       # dev server with hot reload
npm run build     # production build in dist/
```

Pushing to `main` publishes the app to GitHub Pages.

## Server (optional)

The server needs Node.js 24 or newer, and a public HTTPS address that forwards to its port (8095 by default).

```bash
cd server
npm install
npm test                               # also builds the workout card shown in chat
mkdir -p data
node src/cli.js add-user <username>    # prints the password once
PUBLIC_URL=https://your-server.example APP_ORIGINS=https://your-app.example npm start
```

- **App:** build it with `VITE_API_URL=https://your-server.example`, then sign in under Settings.
- **ChatGPT or Claude:** add `https://your-server.example/mcp` as a custom connector and sign in.

To change a password, or if you forget it, run `PUBLIC_URL=https://your-server.example node src/cli.js reset-link` on the server. It prints a link that works once, for 15 minutes.

To connect a Garmin watch, sign in to the app and open Settings > Watch. You need a personal API key from Garmin Connect. It is meant for your own data only, so everyone should run their own server. FitCoach only reads from Garmin. The optional watch app in `watch/` opens your plans in the watch's own strength activity; build it with the Connect IQ SDK and link it in the same settings. The watch face in `watchface/` shows your next workout and weekly goal next to the time, heart rate, steps and calories. Health data is encrypted with keys in `data/health-keys`, which are not part of the database: copying the database alone does not copy readable health data.

`server/deploy.sh` and `server/reset-password.sh` are the scripts for my own machine; `server/fitcoach.service` is an example systemd unit.

## Tech stack

- **App:** vanilla JavaScript, Vite, Workbox, LocalStorage
- **Server:** Express, SQLite, MCP SDK, Web Push

See [CLAUDE.md](CLAUDE.md) for the project structure, architecture and code conventions.

## License

[MIT](LICENSE)
