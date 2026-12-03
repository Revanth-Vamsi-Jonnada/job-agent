# Job Agent container for Render (or any Docker host). No Chromium: PDFs come from the browser's print dialog.
FROM node:20-bookworm-slim

ENV NODE_ENV=production \
    PUBLIC_MODE=1 \
    PORT=10000

WORKDIR /app
COPY --chown=node:node . .
USER node
EXPOSE 10000
HEALTHCHECK --interval=60s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
