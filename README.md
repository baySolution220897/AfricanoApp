# Africano App

A football association application showcasing players and teams from African football.

## Features

- Player profiles
- Team information
- Responsive design

## Getting Started

Open `index.html` in your browser to view the application.

## Deploying to Vercel

This app includes a Node backend and can be deployed to Vercel using the existing `vercel.json` configuration.

### Important notes for Vercel

- Vercel is serverless, so local disk storage is ephemeral.
- The app uses `/tmp` for SQLite and uploads when running on serverless hosts.
- Uploaded files and the local database may be lost when the server restarts.

### Recommended production setup

- Use an external database rather than local SQLite.
- Use cloud storage (e.g. AWS S3, Google Cloud Storage, or Vercel-compatible storage) for uploads.
- Keep static assets in `public` or the top-level project folder.

### Run locally

```bash
npm install
npm start
```
