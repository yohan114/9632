// pm2 process definition — WorkshopOne (PostgreSQL 16+ only).
//   pm2 start ecosystem.config.js
//   pm2 save && pm2 startup   (to relaunch on boot)
module.exports = {
  apps: [
    {
      name: 'workshopone',
      script: 'src/server.js',
      instances: 1, // single Node process; in-process schedulers also use PostgreSQL advisory locks
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      watch: false,
      // ANYTHING SET HERE BEATS .env. The loader in src/config.js only fills in keys that are not
      // already in the real environment, so a value in this file silently wins — the same trap
      // deploy/workshopone.service documents.
      //
      // That is why HOST, PORT, and DATABASE_URL are NOT set here. Each deployment owns its own
      // bind address and PostgreSQL credentials in .env (see .env.example and deploy/DEPLOY.md).
      //
      // Changing this file does not move a process already running: pm2 keeps the environment it
      // was started with, so `pm2 restart` carries the old environment over. It takes
      // `pm2 delete workshopone && pm2 start ecosystem.config.js`.
      env: {
        NODE_ENV: 'production',
        DB_CLIENT: 'postgres',
      },
      out_file: 'logs/workshopone.out.log',
      error_file: 'logs/workshopone.err.log',
      time: true,
    },
  ],
};
