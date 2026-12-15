import Main, { marketData, getVolumeStats, getTraderData, traderDataVersion, getBinLadders } from './backend.mjs';
import { getMayorData, getMaterialTrends } from './mayor.mjs';
import { toTradeMessage } from './trade-format.mjs';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const main = new Main();

let server = http.createServer(function (request, response) {
    // CORS headers for frontend access from port 8080
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    // Handle OPTIONS pre-flight requests
    if (request.method === 'OPTIONS') {
        response.writeHead(200);
        response.end();
        return;
    }

    // API endpoint for trader data
    if (request.url === '/api/trader-data' && request.method === 'GET') {
        // Served from memory so a trade from the mod shows up as soon as it is
        // processed, not after the next save to trader-data.json. The dashboard
        // polls this every ~500ms and the body is over a megabyte, so it is
        // serialized and gzipped once per change, and a poll that already has the
        // current version gets an empty 304 instead of the whole thing again.
        const body = traderDataBody();
        const headers = { "Content-Type": "application/json", "ETag": body.etag, "Cache-Control": "no-cache" };
        if (request.headers['if-none-match'] === body.etag) {
            response.writeHead(304, headers);
            response.end();
            return;
        }
        if (/\bgzip\b/.test(request.headers['accept-encoding'] || '')) {
            response.writeHead(200, { ...headers, "Content-Encoding": "gzip", "Vary": "Accept-Encoding" });
            response.end(body.gzip);
        } else {
            response.writeHead(200, headers);
            response.end(body.json);
        }
        return;
    }

    if (request.url === '/api/market-data' && request.method === 'GET') {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({
            bazaarProducts: marketData.bazaarProducts || {},
            lowestBinPrices: marketData.lowestBinPrices || {},
            staleBinPrices: marketData.staleBinPrices || {},
            binLadders: getBinLadders(),
            lastUpdated: marketData.lastUpdated || null,
            volumeStats: getVolumeStats()
        }));
        return;
    }

    // API endpoint for the static product list (display name -> api-name/type/etc)
    // Mayor reminders and the SkyBlock calendar; see mayor.mjs
    if (request.url === '/api/mayor-data' && request.method === 'GET') {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(getMayorData()));
        return;
    }

    if (request.url === '/api/material-trends' && request.method === 'GET') {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(getMaterialTrends()));
        return;
    }

    if (request.url === '/api/product-list' && request.method === 'GET') {
        response.writeHead(200, { "Content-Type": "application/json" });
        try {
            const fileContent = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'product-list.json'), 'utf8');
            response.end(fileContent);
        } catch (error) {
            console.error('Error reading product list:', error);
            response.end(JSON.stringify({}));
        }
        return;
    }

    // API endpoint for the timestamp of the most recently submitted trade,
    // used by main.py to detect a fresh trade after a period of inactivity
    if (request.url === '/api/last-trade-time' && request.method === 'GET') {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ lastTradeTime: main.lastTradeTime }));
        return;
    }

    // API endpoint for the optimizer's ranked advisory order list, written
    // by optimizer/main.py each poll as data/recommendation.json. The mod
    // reads this to know what to place. If the optimizer isn't running yet there
    // is no file, so respond with an empty, clearly-flagged list rather than a
    // 404 the mod would have to special-case.
    if (request.url === '/api/recommendation' && request.method === 'GET') {
        response.writeHead(200, { "Content-Type": "application/json" });
        try {
            const recPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'recommendation.json');
            response.end(fs.readFileSync(recPath, 'utf8'));
        } catch (error) {
            // ENOENT is expected before the optimizer's first write; only log the rest.
            if (error.code !== 'ENOENT') {
                console.error('Error reading recommendation:', error);
            }
            response.end(JSON.stringify({ available: false, generated_at: null, orders: [] }));
        }
        return;
    }

    // General GET requests
    if (request.method === 'GET') {
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.end("received GET request.");
    }
    // Trade message submissions via POST
    else if (request.method === 'POST') {
        // Over the network a body can arrive in several pieces, so it is parsed once
        // the whole thing is in. Parsing the first piece alone threw and lost the trade.
        const chunks = [];
        request.on('data', chunk => chunks.push(chunk));
        request.on('end', function() {
            let data;
            try {
                data = JSON.parse(Buffer.concat(chunks).toString());
            } catch (error) {
                console.error('Could not parse a POSTed trade message, it was not processed:', error.message);
                response.writeHead(400, { "Content-Type": "text/plain" });
                response.end("could not parse POST body.");
                return;
            }

            // One message or an array of them; see trade-format.mjs for the shape.
            // A message with no time is stamped with when it arrived, so the log
            // keeps it and a replay counts the trade on the right day.
            const receivedAt = Date.now();
            for (const value of Array.isArray(data) ? data : [data]) {
                let message;
                try {
                    message = toTradeMessage(value);
                } catch (error) {
                    console.error(error.message);
                    continue;
                }
                message.time ??= receivedAt;
                pastTradesLogs.push(JSON.stringify(message));
                main.submitTrade(message);
            }

            // Answered once the trades are processed, so a client that reloads
            // trader data right after (the dashboard's delete button) sees the change.
            response.writeHead(200, { "Content-Type": "text/plain" });
            response.end("received POST request.");

            fs.writeFile(
                path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'pastTradesLogs.json'), 
                JSON.stringify(pastTradesLogs, null, 2), 
                function(err) {
                    if (err) {
                        console.error('Error writing pastTradesLogs data file:', err);
                    }
                }
            );
        });
    }
    else {
        response.writeHead(404, { "Content-Type": "text/plain" });
        response.end("Undefined request.");
    }
});

// Cached /api/trader-data body, rebuilt when trader data changes. It is also
// rebuilt after TRADER_DATA_MAX_AGE_MS so a change that somehow skipped the
// version bump still reaches the dashboard within a few seconds.
const TRADER_DATA_MAX_AGE_MS = 5000;
let traderDataCache = null;
function traderDataBody() {
    const version = traderDataVersion();
    const now = Date.now();
    if (!traderDataCache || traderDataCache.version !== version || now - traderDataCache.builtAt > TRADER_DATA_MAX_AGE_MS) {
        const json = Buffer.from(JSON.stringify(getTraderData()));
        const etag = `"${version}-${json.length}-${now}"`;
        // A rebuild with nothing changed keeps the old ETag, so polls stay 304s.
        const unchanged = traderDataCache && traderDataCache.json.equals(json);
        traderDataCache = unchanged
            ? { ...traderDataCache, version, builtAt: now }
            : { version, builtAt: now, json, gzip: zlib.gzipSync(json, { level: 6 }), etag };
    }
    return traderDataCache;
}

let pastTradesLogs = [];

try {
    const fileContent = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'pastTradesLogs.json'), 'utf8');
    pastTradesLogs = JSON.parse(fileContent);
} catch (error) {
    console.error('Error occurred while processing past trade logs.', error);
}

// try {
//     const fileContent = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'trader-data.json'), 'utf8');
    
//     // Check if file is empty
//     if (!fileContent || fileContent.trim() === '') {
//         throw new Error('File is empty for the past');
//     }
    
//     const trader_data = JSON.parse(fileContent);
//     fs.writeFile(
//         path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'Testing', 'trader-data-start.json'),
//         JSON.stringify(trader_data, null, 2), 
//         function(err) {
//             if (err) {
//                 console.error('Error writing start trader data file:', err);
//             }
//         }
//     );
// } catch (error) {
//     console.error('Error reading trader data for the past:', error);
//     // Return default empty structure if file is corrupted/empty
//     const defaultData = {
//         "username": "Kargone",
//         "sell-order-overview": { "sell-orders": [] },
//         "buy-order-overview": { "buy-orders": [] },
//         "short-term-investments": {},
//         "long-term-investments": {},
//         "auction-house-overview": { "auctions": [] },
//         "forge": [],
//         "all-products": {},
//         "daily-profits": {}
//     };
// }


server.listen(8000);
console.log("Server running on port 8000");

// make sure that the trader-data.json will update, and that localhost can access the dashboard.