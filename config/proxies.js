const fs = require("fs");
const path = require("path");

const PROXIES_TXT_PATH = path.join(__dirname, "proxies.txt");
const PROXIES_JSON_PATH = path.join(__dirname, "proxies.json");

function loadProxiesFromTxt() {
    if (fs.existsSync(PROXIES_TXT_PATH)) {
        const content = fs.readFileSync(PROXIES_TXT_PATH, "utf8");
        return content.split(/\r?\n/).filter(line => line.trim() !== "" && !line.startsWith("#"));
    }
    return [];
}

function loadProxiesFromJson() {
    if (fs.existsSync(PROXIES_JSON_PATH)) {
        try {
            const content = fs.readFileSync(PROXIES_JSON_PATH, "utf8");
            const json = JSON.parse(content);
            if (Array.isArray(json)) {
                return json.map(p => p.trim()).filter(p => p !== "");
            }
        } catch (e) {
            console.error("Error parsing proxies.json:", e.message);
        }
    }
    return [];
}

function loadProxiesFromEnv() {
    if (process.env.PROXY_LIST) {
        return process.env.PROXY_LIST.split(",").map(p => p.trim()).filter(p => p !== "");
    }
    return [];
}

module.exports = function loadProxies() {
    let proxies = [];

    // Load from environment variable first (highest priority)
    proxies = proxies.concat(loadProxiesFromEnv());

    // Load from JSON file
    if (proxies.length === 0) {
        proxies = proxies.concat(loadProxiesFromJson());
    }

    // Load from TXT file
    if (proxies.length === 0) {
        proxies = proxies.concat(loadProxiesFromTxt());
    }

    if (proxies.length > 0) {
        console.log(`Loaded ${proxies.length} proxies.`);
    } else {
        console.warn("No proxies loaded. Bot will operate without proxies.");
    }

    return proxies;
};
