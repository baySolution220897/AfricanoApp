const express = require('express');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const sqlite3 = require('sqlite3');

const app = express();
const HOST = process.env.HOST || '0.0.0.0';
const PORT = process.env.PORT || 3000;
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.FUNCTIONS_WORKER_RUNTIME);
const defaultDbPath = isServerless ? path.join('/tmp', 'app.db') : path.join(__dirname, 'app.db');
const defaultUploadsDir = isServerless ? path.join('/tmp', 'uploads') : path.join(__dirname, 'uploads');
const DB_PATH = process.env.DB_PATH || defaultDbPath;
const LEGACY_USERS_PATH = path.join(__dirname, 'users.json');
const LEGACY_GALLERY_PATH = path.join(__dirname, 'uploads.json');
const UPLOADS_DIR = process.env.UPLOADS_DIR || defaultUploadsDir;

try {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
} catch (err) {
  console.warn(`Unable to create uploads directory ${UPLOADS_DIR}:`, err.message);
}

let db;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const sqliteFlags = sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE;
    const filePath = DB_PATH;

    const connection = new sqlite3.Database(filePath, sqliteFlags, async (err) => {
      if (err) {
        console.error(`SQLite open failed for ${filePath}:`, err.message);
        if (filePath !== ':memory:') {
          console.warn('Falling back to in-memory database. Data will not persist on restart.');
          const memoryDb = new sqlite3.Database(':memory:', sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE, (memoryErr) => {
            if (memoryErr) {
              reject(memoryErr);
            } else {
              db = memoryDb;
              resolve(db);
            }
          });
        } else {
          reject(err);
        }
      } else {
        db = connection;
        resolve(db);
      }
    });
  });
}

function getDb() {
  if (!db) {
    throw new Error('Database is not initialized');
  }
  return db;
}

function runQuery(sql, params = []) {
  return new Promise((resolve, reject) => {
    getDb().run(sql, params, function (err) {
      if (err) reject(err);
      else resolve(this);
    });
  });
}

function queryAll(sql, params = []) {
  return new Promise((resolve, reject) => {
    getDb().all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

function queryOne(sql, params = []) {
  return new Promise((resolve, reject) => {
    getDb().get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname) || '.png';
    cb(null, `upload-${uniqueSuffix}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image uploads are allowed.'));
    }
  }
});

let initPromise = null;

async function ensureDatabaseReady() {
  if (!initPromise) {
    initPromise = openDatabase()
      .then(initDatabase)
      .catch((error) => {
        console.error('Database initialization failed:', error.message);
        throw error;
      });
  }
  return initPromise;
}

async function initDatabase() {
  await runQuery(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await runQuery(`
    CREATE TABLE IF NOT EXISTS gallery_images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      image TEXT NOT NULL,
      uploaded_by TEXT NOT NULL,
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await migrateLegacyData();
}

async function migrateLegacyData() {
  try {
    const userCount = await queryOne('SELECT COUNT(*) AS count FROM users');
    if (userCount.count === 0 && fs.existsSync(LEGACY_USERS_PATH)) {
      const legacyUsers = JSON.parse(fs.readFileSync(LEGACY_USERS_PATH, 'utf8'));
      for (const user of legacyUsers) {
        if (user && user.name) {
          await runQuery('INSERT OR IGNORE INTO users (id, name, password) VALUES (?, ?, ?)', [user.id || null, user.name, user.password]);
        }
      }
    }

    const galleryCount = await queryOne('SELECT COUNT(*) AS count FROM gallery_images');
    if (galleryCount.count === 0 && fs.existsSync(LEGACY_GALLERY_PATH)) {
      const legacyEntries = JSON.parse(fs.readFileSync(LEGACY_GALLERY_PATH, 'utf8'));
      for (const entry of legacyEntries) {
        if (entry && entry.image) {
          await runQuery(
            'INSERT OR IGNORE INTO gallery_images (id, title, image, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?)',
            [entry.id || null, entry.title || 'Shared moment', entry.image, entry.uploadedBy || entry.uploaded_by || 'Member', entry.uploadedAt || new Date().toISOString()]
          );
        }
      }
    }
  } catch (error) {
    console.log('Legacy data migration skipped:', error.message);
  }
}

function normalizeImagePath(image) {
  if (!image) return '';
  if (/^https?:\/\//.test(image) || image.startsWith('/')) return image;
  return `/${image}`;
}

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
if (UPLOADS_DIR) {
  app.use('/uploads', express.static(UPLOADS_DIR));
}
app.use(express.static(__dirname));

app.post('/api/signup', async (req, res) => {
  await ensureDatabaseReady();
  const { name, password } = req.body;

  if (!name || !password) {
    return res.status(400).json({ success: false, message: 'Name and password are required.' });
  }

  const normalized = name.trim().toLowerCase();
  const existing = await queryOne('SELECT id FROM users WHERE name = ?', [normalized]);

  if (existing) {
    return res.status(409).json({ success: false, message: 'User already exists.' });
  }

  const hashedPassword = bcrypt.hashSync(password, 10);
  const result = await runQuery('INSERT INTO users (name, password) VALUES (?, ?)', [normalized, hashedPassword]);

  return res.json({ success: true, message: 'Account created successfully.', user: { id: result.lastID, name } });
});

app.post('/api/signin', async (req, res) => {
  await ensureDatabaseReady();
  const { name, password } = req.body;

  if (!name || !password) {
    return res.status(400).json({ success: false, message: 'Name and password are required.' });
  }

  const normalized = name.trim().toLowerCase();
  const user = await queryOne('SELECT id, name, password FROM users WHERE name = ?', [normalized]);

  if (!user || !bcrypt.compareSync(password, user.password)) {
    return res.status(401).json({ success: false, message: 'Invalid credentials.' });
  }

  return res.json({ success: true, message: 'Login successful.', user: { id: user.id, name: user.name } });
});

app.get('/api/gallery-images', async (req, res) => {
  await ensureDatabaseReady();
  const uploaded = await queryAll('SELECT id, title, image, uploaded_by AS uploadedBy, uploaded_at AS uploadedAt FROM gallery_images ORDER BY id DESC LIMIT 12');
  const defaults = [
    { id: 'default-1', title: 'Morning training drills', image: 'africano11.jpg', uploadedBy: 'Africano FC' },
    { id: 'default-2', title: 'Team focus and discipline', image: 'africano15.jpg', uploadedBy: 'Africano FC' },
    { id: 'default-3', title: 'Community football energy', image: 'africano17.jpg', uploadedBy: 'Africano FC' },
    { id: 'default-4', title: 'Skill development in action', image: 'africano4.jpg', uploadedBy: 'Africano FC' },
    { id: 'default-5', title: 'Professional-level preparation', image: 'africano5.jpg', uploadedBy: 'Africano FC' },
    { id: 'default-6', title: 'Match-day atmosphere', image: 'africano20.jpg', uploadedBy: 'Africano FC' }
  ];

  const combined = [
    ...uploaded.map(entry => ({ ...entry, image: normalizeImagePath(entry.image) })),
    ...defaults.map(entry => ({ ...entry, image: normalizeImagePath(entry.image) }))
  ];

  res.json(combined.slice(0, 12));
});

app.post('/api/upload', upload.single('photo'), async (req, res) => {
  await ensureDatabaseReady();
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'Please choose an image to upload.' });
  }

  const memberName = (req.body.memberName || '').trim() || 'Member';
  const fileUrl = `/uploads/${req.file.filename}`;
  await runQuery('INSERT INTO gallery_images (title, image, uploaded_by) VALUES (?, ?, ?)', [`${memberName} shared a moment`, fileUrl, memberName]);

  return res.json({ success: true, message: 'Image uploaded successfully.', image: fileUrl });
});

if (require.main === module) {
  console.log('Starting Africano App...');
  console.log(`Environment: ${isServerless ? 'serverless' : 'stateful'}`);
  console.log(`Database path: ${DB_PATH}`);
  console.log(`Uploads directory: ${UPLOADS_DIR}`);

  ensureDatabaseReady()
    .then(() => {
      app.listen(PORT, HOST, () => {
        console.log(`Server running on http://${HOST}:${PORT}`);
        if (isServerless) {
          console.log('Running in a serverless environment. Local data persistence may not survive restarts.');
        }
      });
    })
    .catch((error) => {
      console.error('Failed to initialize database:', error);
      process.exit(1);
    });
}

module.exports = app;
