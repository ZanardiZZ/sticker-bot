/**
 * Database schema initialization and migrations
 */

const { initializeLidMappingTable } = require('../models/lidMapping');

function initializeTables(db) {
  return new Promise((resolve, reject) => {
    db.serialize(() => {
      // Main media table
      db.run(`
        CREATE TABLE IF NOT EXISTS media (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_id TEXT NOT NULL,
          group_id TEXT,
          sender_id TEXT,
          file_path TEXT NOT NULL,
          mimetype TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          description TEXT,
          hash_visual TEXT,
          hash_md5 TEXT,
          nsfw INTEGER DEFAULT 0,
          count_random INTEGER DEFAULT 0
        )
      `);

      db.run(`CREATE TABLE IF NOT EXISTS media_audio (
        media_id INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
        file_path TEXT NOT NULL,
        mimetype TEXT NOT NULL,
        audio_description TEXT
      )`);
      db.run('ALTER TABLE media_audio ADD COLUMN audio_description TEXT', (err) => {
        if (err && !/duplicate column name/i.test(err.message || '')) {
          console.error('[DB] Failed to add media_audio.audio_description:', err.message);
        }
      });

      // Rich internal sticker metadata; never replaces media.description
      db.run(`CREATE TABLE IF NOT EXISTS media_metadata (
        media_id INTEGER PRIMARY KEY, visual_action TEXT, emotion TEXT, ocr_text TEXT,
        cultural_reference TEXT, usage_intent TEXT, context_signals TEXT, updated_at INTEGER NOT NULL,
        FOREIGN KEY(media_id) REFERENCES media(id) ON DELETE CASCADE
      )`);

      // Asynchronous advanced sticker reviews; preserves the original E2B result.
      db.run(`CREATE TABLE IF NOT EXISTS sticker_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT, media_id INTEGER NOT NULL, requester_id TEXT NOT NULL,
        mode TEXT NOT NULL, status TEXT NOT NULL, review_json TEXT, error TEXT,
        requested_at INTEGER NOT NULL, completed_at INTEGER,
        FOREIGN KEY(media_id) REFERENCES media(id) ON DELETE CASCADE
      )`);

      // Processed files tracking table
      db.run(`
        CREATE TABLE IF NOT EXISTS processed_files (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_name TEXT UNIQUE NOT NULL,
          last_modified INTEGER NOT NULL
        )
      `);

      // Tags table
      db.run(`
        CREATE TABLE IF NOT EXISTS tags (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT UNIQUE NOT NULL,
          usage_count INTEGER DEFAULT 0
        )
      `);

      // Media-tags relationship table
      db.run(`
        CREATE TABLE IF NOT EXISTS media_tags (
          media_id INTEGER NOT NULL,
          tag_id INTEGER NOT NULL,
          PRIMARY KEY(media_id, tag_id),
          FOREIGN KEY(media_id) REFERENCES media(id) ON DELETE CASCADE,
          FOREIGN KEY(tag_id) REFERENCES tags(id) ON DELETE CASCADE
        )
      `);

      // Users table for web interface
      db.run(`
        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'admin',
          created_at INTEGER NOT NULL,
          status TEXT DEFAULT 'approved',
          must_change_password INTEGER DEFAULT 0,
          password_updated_at INTEGER,
          phone_number TEXT,
          whatsapp_jid TEXT,
          whatsapp_verified INTEGER DEFAULT 0,
          email TEXT,
          email_confirmed INTEGER DEFAULT 0,
          email_confirmation_token TEXT,
          email_confirmation_expires INTEGER
        )
      `);

      // Keep existing installations compatible with WhatsApp verification fields.
      db.run(`ALTER TABLE users ADD COLUMN whatsapp_jid TEXT`, (err) => {
        if (err && !/duplicate column name/i.test(err.message)) {
          console.warn('[DB] Could not add users.whatsapp_jid:', err.message);
        }
      });
      db.run(`ALTER TABLE users ADD COLUMN whatsapp_verified INTEGER DEFAULT 0`, (err) => {
        if (err && !/duplicate column name/i.test(err.message)) {
          console.warn('[DB] Could not add users.whatsapp_verified:', err.message);
        }
      });

      // Contacts table for display names
      db.run(`
        CREATE TABLE IF NOT EXISTS contacts (
          sender_id TEXT PRIMARY KEY,
          display_name TEXT,
          updated_at INTEGER DEFAULT (strftime('%s','now'))
        )
      `);

      db.run(`
        CREATE TABLE IF NOT EXISTS groups (
          group_id TEXT PRIMARY KEY,
          display_name TEXT,
          last_interaction_ts INTEGER,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
        )
      `);

      db.run(`
        CREATE TABLE IF NOT EXISTS command_usage (
          command TEXT NOT NULL,
          user_id TEXT NOT NULL,
          usage_count INTEGER NOT NULL DEFAULT 1,
          last_used INTEGER NOT NULL,
          PRIMARY KEY (command, user_id)
        )
      `);

      // Version tracking table for SemVer implementation
      db.run(`
        CREATE TABLE IF NOT EXISTS version_info (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          major INTEGER NOT NULL DEFAULT 1,
          minor INTEGER NOT NULL DEFAULT 0,
          patch INTEGER NOT NULL DEFAULT 0,
          pre_release TEXT,
          build_metadata TEXT,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')*1000),
          created_by TEXT,
          description TEXT,
          hidden_data TEXT,
          is_current INTEGER DEFAULT 1
        )
      `);

      // Analytics tables (if enabled)
      db.run(`
        CREATE TABLE IF NOT EXISTS request_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          ip TEXT,
          path TEXT,
          method TEXT,
          status INTEGER,
          duration_ms INTEGER,
          referrer TEXT,
          user_agent TEXT,
          user_id INTEGER
        )
      `);

      db.run(`
        CREATE TABLE IF NOT EXISTS ip_rules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ip TEXT NOT NULL,
          action TEXT NOT NULL,
          reason TEXT,
          expires_at INTEGER,
          created_at INTEGER NOT NULL,
          created_by TEXT
        )
      `);

      db.run(`
        CREATE TABLE IF NOT EXISTS media_delete_requests (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          media_id INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          group_id TEXT,
          first_requested_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          last_requested_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          UNIQUE(media_id, user_id),
          FOREIGN KEY(media_id) REFERENCES media(id) ON DELETE CASCADE
        )
      `);

      // Sticker packs tables
      db.run(`
        CREATE TABLE IF NOT EXISTS sticker_packs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pack_id TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL UNIQUE,
          description TEXT,
          created_by TEXT,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          sticker_count INTEGER DEFAULT 0,
          max_stickers INTEGER DEFAULT 30
        )
      `);

      db.run(`
        CREATE TABLE IF NOT EXISTS pack_stickers (
          pack_id INTEGER NOT NULL,
          media_id INTEGER NOT NULL,
          position INTEGER NOT NULL,
          added_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          PRIMARY KEY(pack_id, media_id),
          FOREIGN KEY(pack_id) REFERENCES sticker_packs(id) ON DELETE CASCADE,
          FOREIGN KEY(media_id) REFERENCES media(id) ON DELETE CASCADE
        )
      `);

      // Processed messages table for history recovery
      db.run(`
        CREATE TABLE IF NOT EXISTS processed_messages (
          message_id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL,
          processed_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
        )
      `);

      // Direct-message authorization shared by the bot and web admin.
      db.run(`
        CREATE TABLE IF NOT EXISTS dm_users (
          user_id TEXT PRIMARY KEY,
          allowed INTEGER NOT NULL DEFAULT 0,
          blocked INTEGER NOT NULL DEFAULT 0,
          note TEXT,
          last_activity INTEGER,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
        )
      `);

      // Public WhatsApp DM access: persistent daily quota and delivery audit.
      // Access itself remains controlled by dm_users.allowed/blocked and feature flags.
      db.run(`
        CREATE TABLE IF NOT EXISTS public_dm_daily_usage (
          user_id TEXT NOT NULL,
          quota_day TEXT NOT NULL,
          used_count INTEGER NOT NULL DEFAULT 0,
          last_delivery_at INTEGER,
          PRIMARY KEY (user_id, quota_day)
        )
      `);
      db.run(`
        CREATE TABLE IF NOT EXISTS public_dm_delivery_usage (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id TEXT NOT NULL,
          media_id INTEGER NOT NULL,
          request_message_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('reserved','sent','failed','uncertain')),
          error_code TEXT,
          requested_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(user_id, request_message_id),
          FOREIGN KEY(media_id) REFERENCES media(id) ON DELETE CASCADE
        )
      `);

      // Message-media link table for reaction tracking
      db.run(`
        CREATE TABLE IF NOT EXISTS message_media_links (
          message_id TEXT PRIMARY KEY,
          media_id INTEGER NOT NULL,
          chat_id TEXT NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          FOREIGN KEY(media_id) REFERENCES media(id) ON DELETE CASCADE
        )
      `);

      // Media reactions table
      db.run(`
        CREATE TABLE IF NOT EXISTS media_reactions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          media_id INTEGER NOT NULL,
          message_id TEXT NOT NULL,
          reactor_jid TEXT NOT NULL,
          emoji TEXT NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          UNIQUE(media_id, reactor_jid, emoji),
          FOREIGN KEY(media_id) REFERENCES media(id) ON DELETE CASCADE
        )
      `);

      // Hash buckets for LSH (Locality-Sensitive Hashing) optimization
      db.run(`
        CREATE TABLE IF NOT EXISTS hash_buckets (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          media_id INTEGER NOT NULL,
          bucket_key TEXT NOT NULL,
          hash_visual TEXT NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          FOREIGN KEY(media_id) REFERENCES media(id) ON DELETE CASCADE
        )
      `);

      // Sender stats for materialized view optimization
      db.run(`
        CREATE TABLE IF NOT EXISTS sender_stats (
          sender_id TEXT PRIMARY KEY,
          sticker_count INTEGER DEFAULT 0,
          last_updated INTEGER NOT NULL DEFAULT (strftime('%s','now'))
        )
      `);

      // Media processing metrics for performance tracking
      db.run(`
        CREATE TABLE IF NOT EXISTS media_processing_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          media_id INTEGER,
          processing_start_ts INTEGER NOT NULL,
          processing_end_ts INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          media_type TEXT NOT NULL,
          file_size_bytes INTEGER,
          success INTEGER DEFAULT 1,
          FOREIGN KEY(media_id) REFERENCES media(id) ON DELETE CASCADE
        )
      `);

      // Backward-compatible media hash semantics migration. hash_md5 remains the source/inbound hash.
      db.run('ALTER TABLE media ADD COLUMN hash_md5_stored TEXT', (err) => {
        if (err && !/duplicate column name/i.test(err.message || '')) {
          console.error('[DB] Failed to add media.hash_md5_stored:', err.message);
        }
      });

      // Payment entitlements and Mercado Pago Orders integration.
      db.run(`CREATE TABLE IF NOT EXISTS payment_access_tokens (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
        used_at INTEGER, created_at INTEGER NOT NULL
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS payment_orders (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
        provider_order_id TEXT UNIQUE, idempotency_key TEXT NOT NULL UNIQUE,
        external_reference TEXT NOT NULL UNIQUE, amount_cents INTEGER NOT NULL,
        status TEXT NOT NULL, provider_status TEXT, provider_status_detail TEXT,
        provider_response_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(token_hash, status)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS payment_webhook_events (
        event_key TEXT PRIMARY KEY, provider TEXT NOT NULL, provider_order_id TEXT,
        status TEXT NOT NULL, error_code TEXT, received_at INTEGER NOT NULL,
        processed_at INTEGER
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS dm_entitlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, provider TEXT NOT NULL,
        provider_order_id TEXT NOT NULL UNIQUE, provider_payment_id TEXT, status TEXT NOT NULL,
        amount_cents INTEGER NOT NULL, granted_at INTEGER, expires_at INTEGER,
        updated_at INTEGER NOT NULL, UNIQUE(provider, provider_payment_id)
      )`);

      // Create indexes for performance
      createIndexes(db);

      // Initialize LID mapping table
      initializeLidMappingTable(db).then(() => {
        // Check media count after tables are created
        db.get('SELECT COUNT(*) as total FROM media', (err, row) => {
          if (err) {
            console.error("[DB] ERRO ao acessar tabela 'media':", err);
            reject(err);
          } else {
            console.log(`[DB] Tabela 'media' tem ${row.total} registros.`);
            resolve();
          }
        });
      }).catch((error) => {
        console.error('[DB] Erro ao inicializar tabela LID mapping:', error);
        reject(error);
      });
    });
  });
}

function createIndexes(db) {
  // Primary indexes for media table
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_metadata_action ON media_metadata(visual_action)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_metadata_emotion ON media_metadata(emotion)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_timestamp ON media(timestamp DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_sender_id ON media(sender_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_nsfw ON media(nsfw)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_count_random ON media(count_random DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_file_path ON media(file_path)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_description ON media(description)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_nsfw_timestamp ON media(nsfw, timestamp DESC)`);
  
  // Critical indexes for duplicate detection
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_hash_visual ON media(hash_visual)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_hash_md5 ON media(hash_md5)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_hash_md5_stored ON media(hash_md5_stored)`);

  // Tag-related indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_tags_tag_id ON media_tags(tag_id)`);

  // Group metadata indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_groups_display_name ON groups(display_name)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_groups_last_interaction ON groups(last_interaction_ts DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_tags_media_id ON media_tags(media_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_tags_name ON tags(name)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_tags_usage_count ON tags(usage_count DESC)`);

  // Contact indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_contacts_display_name ON contacts(display_name)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_contacts_sender_id ON contacts(sender_id)`);

  // Media chat_id index for filtering
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_chat_id ON media(chat_id)`);

  // Hash buckets indexes for LSH
  db.run(`CREATE INDEX IF NOT EXISTS idx_hash_buckets_bucket_key ON hash_buckets(bucket_key)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_hash_buckets_media_id ON hash_buckets(media_id)`);

  // Sender stats index
  db.run(`CREATE INDEX IF NOT EXISTS idx_sender_stats_count ON sender_stats(sticker_count DESC)`);

  // Media processing log indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_processing_log_ts ON media_processing_log(processing_end_ts DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_processing_log_media_id ON media_processing_log(media_id)`);

  // Version indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_version_info_current ON version_info(is_current)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_version_info_created_at ON version_info(created_at DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_delete_requests_media_id ON media_delete_requests(media_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_delete_requests_group_media ON media_delete_requests(group_id, media_id)`);
  
  // Sticker packs indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_sticker_packs_name ON sticker_packs(name)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_sticker_packs_created_at ON sticker_packs(created_at DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_pack_stickers_pack_id ON pack_stickers(pack_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_pack_stickers_media_id ON pack_stickers(media_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_pack_stickers_position ON pack_stickers(pack_id, position)`);
  
  // Processed messages indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_processed_messages_chat_id ON processed_messages(chat_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_processed_messages_processed_at ON processed_messages(processed_at DESC)`);

  // Public DM quota and delivery indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_public_dm_daily_usage_day ON public_dm_daily_usage(quota_day DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_public_dm_delivery_user_time ON public_dm_delivery_usage(user_id, requested_at DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_public_dm_delivery_status ON public_dm_delivery_usage(status)`);

  // Message-media links indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_message_media_links_media_id ON message_media_links(media_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_message_media_links_chat_id ON message_media_links(chat_id)`);

  // Media reactions indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_reactions_media_id ON media_reactions(media_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_reactions_message_id ON media_reactions(message_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_reactions_reactor_jid ON media_reactions(reactor_jid)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_media_reactions_emoji ON media_reactions(emoji)`);
}

module.exports = { initializeTables };
