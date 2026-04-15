FROM node:20-bullseye AS builder

# Install runtime dependencies for media processing
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ffmpeg python3 python3-pip \
    && pip3 install --no-cache-dir -U yt-dlp \
    && rm -rf /var/lib/apt/lists/*

# Create app directory
WORKDIR /app

# Copy package metadata and install production dependencies
COPY package*.json ./
RUN npm install --production

# Copy source code
COPY . .

# Expose the application port (can be overridden by PORT env)
EXPOSE 5000

# Start the bot
CMD ["node","index.js"]