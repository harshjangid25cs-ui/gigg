module.exports = {
  apps: [
    {
      name: "giggs-wa-worker",
      script: "./src/pg-boot.js",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      env: {
        NODE_ENV: "production",
        HOST: "0.0.0.0",
        WA_WORKER_PORT: 4100,
      },
    },
  ],
};
