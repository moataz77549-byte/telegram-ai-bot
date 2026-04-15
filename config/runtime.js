const os = require('os');

module.exports = {
    // Runtime-specific settings, detected at startup
    os: {
        hostname: os.hostname(),
        type: os.type(),
        platform: os.platform(),
        arch: os.arch(),
        release: os.release(),
        uptime: os.uptime(),
        loadavg: os.loadavg(),
        totalmem: os.totalmem(),
        freemem: os.freemem(),
        cpus: os.cpus().length,
    },
    node: {
        version: process.version,
        pid: process.pid,
        cwd: process.cwd(),
    },
    deployment: {
        // These will be populated at startup based on environment
        isRailway: !!process.env.RAILWAY_STATIC_URL,
        isRender: !!process.env.RENDER,
    },
};
