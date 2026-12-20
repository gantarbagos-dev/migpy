module.exports = {
  apps: [
    {
      name: 'migsockpy',
      script: 'npx',
      args: 'tsx server.ts',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        PORT: 24002,
      },
    },
  ],
};
