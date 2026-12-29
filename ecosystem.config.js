'use strict';

// pm2 でアプリと再起動ゲートを一緒に立てる設定。
// ゲートは restartGate が有効なときだけ動く。有効化は server/.env の
// NYAITTER_RESTART_GATE=1 で行い、アプリは内部ポートへ移る。
// 使い方: pm2 start ecosystem.config.js
// デプロイ時の再起動は従来どおり pm2 restart nyaitter-server だけでよい。
module.exports = {
    apps: [
        {
            name: 'nyaitter-server',
            script: 'server/index.js',
            // fork モードのときだけ node_args が起動引数として渡る。
            exec_mode: 'fork',
            autorestart: true,
            kill_timeout: 10000,
            node_args: ['--max-old-space-size=384'],
            env: {
                NODE_ENV: 'production',
            },
        },
        {
            name: 'nyaitter-gate',
            script: 'server/restart-gate.js',
            instances: 1,
            autorestart: true,
            kill_timeout: 5000,
            env: {
                NODE_ENV: 'production',
            },
        },
    ],
};
