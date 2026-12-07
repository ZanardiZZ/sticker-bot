'use strict';

const { db } = require('../connection');

function saveMediaAudio(mediaId, filePath, mimetype, audioDescription = null) {
  return new Promise((resolve, reject) => db.run(
    'INSERT INTO media_audio (media_id, file_path, mimetype, audio_description) VALUES (?, ?, ?, ?) ON CONFLICT(media_id) DO UPDATE SET file_path = excluded.file_path, mimetype = excluded.mimetype, audio_description = excluded.audio_description',
    [mediaId, filePath, mimetype, audioDescription],
    (error) => error ? reject(error) : resolve()
  ));
}

module.exports = { saveMediaAudio };
