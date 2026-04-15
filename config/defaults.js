module.exports = {
    queueConcurrency: 2,
    retryCount: 3,
    retryDelay: 5000, // 5 seconds
    downloadTimeout: 60000, // 60 seconds
    tempCleanupInterval: 3600000, // 1 hour
    ytDlpFlags: [
        "--format", "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
        "--restrict-filenames",
        "--no-playlist",
        "--geo-bypass",
    ],
    ffmpegFlags: [
        "-c:v", "libx264",
        "-preset", "medium",
        "-crf", "23",
        "-c:a", "aac",
        "-b:a", "128k",
    ],
    maxFileSize: 1990 * 1024 * 1024, // 1.99 GB to be safe
    featureFlags: {
        trimming: true,
        audioOnly: true,
        qualitySelection: true,
        adminDashboard: true,
    },
    logging: {
        level: "info",
    },
    healthcheck: {
        port: 3000,
    },
    polling: true, // Default to polling, webhook needs explicit URL
};
