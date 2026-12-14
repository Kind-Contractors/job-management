# DEV-only route optimisation relay. Build dist/server.mjs first (node build.mjs). No dependencies are installed in the image.
FROM node:22-slim
WORKDIR /app
COPY dist/server.mjs ./server.mjs
ENV NODE_ENV=production
USER node
CMD ["node", "server.mjs"]
