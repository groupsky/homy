FROM ghcr.io/groupsky/homy/node:18.20.8-alpine

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci --omit=dev

# Copy application code
COPY . .

# Run as non-root user
USER node

# node runs as the main process so it gets the SIGTERM of `docker stop`
# itself (npm and its shell would stand between it and the signal)
CMD ["node", "index.js"]