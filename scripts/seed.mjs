// SPDX-License-Identifier: AGPL-3.0-or-later
import pg from 'pg';
const db = new pg.Client({connectionString:process.env.ADMIN_DATABASE_URL||process.env.DATABASE_URL}); await db.connect();
await db.query(`CREATE TABLE IF NOT EXISTS artists (
 id serial PRIMARY KEY, name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100), city text NOT NULL, bio text NOT NULL);
CREATE TABLE IF NOT EXISTS artworks (
 id serial PRIMARY KEY, title text NOT NULL CHECK(length(title) BETWEEN 1 AND 160),
 artist_id integer NOT NULL REFERENCES artists(id), medium text NOT NULL CHECK(medium IN ('Oil on canvas','Acrylic','Watercolor','Mixed media','Print')),
 year integer NOT NULL CHECK(year BETWEEN 1800 AND 2100), status text NOT NULL CHECK(status IN ('In collection','On loan','Available')),
 price numeric(12,2) NOT NULL CHECK(price >= 0), location text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
 image_key integer NOT NULL DEFAULT 1 CHECK(image_key BETWEEN 1 AND 12), version integer NOT NULL DEFAULT 1,
 updated_at timestamptz NOT NULL DEFAULT now());`);
if (!(await db.query('SELECT count(*) FROM artists')).rows[0].count.match(/^0$/)) {console.log('Existing seed retained; no records changed.'); await db.end();process.exit(0);}
await db.query('BEGIN');
try {
for (const [name,city,bio] of [
 ['Mara Solis','Santa Fe, NM','Fictional artist exploring the quiet geometry of desert landscapes.'],
 ['Theo Park','Portland, OR','Fictional painter working with botanical forms, texture, and muted color.'],
 ['Ada Laurent','Hudson, NY','Fictional artist making studies of light, architecture, and everyday spaces.'],
 ['Emil Okafor','Asheville, NC','Fictional printmaker experimenting with rhythm and abstract forms.']]) await db.query('INSERT INTO artists(name,city,bio) VALUES($1,$2,$3)',[name,city,bio]);
const works = [
 ['A quieter horizon',1,'Oil on canvas',2024,'In collection',2400,'North wall','A warm study of the space between land and sky.'],
 ['Botanical interval',2,'Acrylic',2025,'Available',1800,'Studio / Rack A','Layered greens and a small moment of stillness.'],
 ['Window, late afternoon',3,'Oil on canvas',2023,'On loan',3200,'Gallery / West','On loan for the autumn exhibition.'],
 ['Ochre arrangement',1,'Mixed media',2025,'In collection',1600,'Studio / Rack B','An experiment with pigment, paper, and curved forms.'],
 ['Soft architecture',3,'Watercolor',2024,'Available',950,'Flat file / 02','Pale walls, a blue opening, and shifting shadows.'],
 ['Rhythm in terracotta',4,'Print',2025,'In collection',650,'Flat file / 01','Edition 3 of 20.'],
 ['Field notes no. 8',2,'Watercolor',2024,'In collection',720,'North wall','Small botanical observations from an imagined garden.'],
 ['The blue hour',3,'Acrylic',2022,'On loan',2100,'Gallery / East','A study in blue, peach, and negative space.'],
 ['Dune / fragment',1,'Oil on canvas',2025,'Available',2800,'Studio / Rack A','Desert forms reduced to their simplest lines.'],
 ['Counterpoint',4,'Mixed media',2024,'In collection',1350,'South wall','Two forms in quiet conversation.'],
 ['Garden after rain',2,'Acrylic',2025,'Available',1950,'Studio / Rack B','Soft green shapes against a chalk ground.'],
 ['Evening edition',4,'Print',2023,'In collection',480,'Flat file / 01','Edition 7 of 30.']];
for (const [i,w] of works.entries()) await db.query('INSERT INTO artworks(title,artist_id,medium,year,status,price,location,notes,image_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[...w,i+1]);
await db.query('COMMIT');console.log('Seeded 4 fictional artists and 12 synthetic artworks.');
} catch(e) {await db.query('ROLLBACK');throw e;} finally {await db.end();}
