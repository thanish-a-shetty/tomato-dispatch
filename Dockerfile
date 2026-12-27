FROM oven/bun:1.4.5-slim
WORKDIR /app
COPY package.json tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
ENV NODE_ENV=production PORT=3000
USER bun
EXPOSE 3000
CMD ["bun", "src/main.ts"]
