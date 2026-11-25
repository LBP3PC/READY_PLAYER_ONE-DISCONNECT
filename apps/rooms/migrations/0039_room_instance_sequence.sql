-- Le compteur des identifiants d’instance : un id attribué ne l’est plus jamais.
--
-- `createRoomInstance` allouait `MAX(id) + 1`. Le balayage supprime justement les
-- instances vides, souvent les plus récentes : le numéro de la ligne supprimée revenait
-- donc à la session suivante, y compris celle qui remplace l’instance disparue. Le client
-- distingue deux salles par un `roomInstanceId` QUI CHANGE, donc réutiliser l’id fait
-- tourner le chargement dans le vide.
--
-- Une table plutôt qu’`AUTOINCREMENT` : l’id vit dans le blob JSON, pas dans une colonne
-- sur laquelle SQLite pourrait tenir sa propre séquence.
CREATE TABLE IF NOT EXISTS room_instance_sequence (
  only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
  last_id INTEGER NOT NULL
);

-- Amorçage : reparti du plus grand id déjà en base, pour ne jamais reculer sous une
-- instance vivante (au premier passage, la table est vide, MAX(id) vaut NULL).
INSERT OR IGNORE INTO room_instance_sequence (only_row, last_id)
  SELECT 1, COALESCE((SELECT MAX(id) FROM room_instance), 1000000);
