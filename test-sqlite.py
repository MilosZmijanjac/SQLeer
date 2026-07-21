#!/usr/bin/env python3
"""Execute SQLeer-generated SQLite SQL against an in-memory SQLite database."""
import json
import sqlite3
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent
node_script = r'''
const C=require('./sqleer-core.js');
const current=`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);`;
const desired=`
CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NULL);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  total NUMERIC NOT NULL CHECK (total >= 0),
  CONSTRAINT fk_orders_users FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX ix_orders_user ON orders(user_id);
`;
const a=C.parseSchema(current,'sqlite');
const b=C.parseSchema(desired,'sqlite');
if(!a.valid||!b.valid) throw new Error(JSON.stringify([...a.warnings,...b.warnings]));
const migration=C.generateMigration(C.diffSchemas(a,b),'sqlite',{includeDestructive:false});
if(migration.blocked.length) throw new Error(JSON.stringify(migration.blocked));
const inserts=C.generateInsertFromJson([{name:"O'Brien",email:'o@example.com'},{name:'Ana',email:null}],'users','sqlite');
process.stdout.write(JSON.stringify({current,migration:migration.sql,inserts}));
'''
result = subprocess.run(
    ["node", "-e", node_script],
    cwd=ROOT,
    check=True,
    capture_output=True,
    text=True,
)
payload = json.loads(result.stdout)

con = sqlite3.connect(":memory:")
con.execute("PRAGMA foreign_keys = ON")
con.executescript(payload["current"])
con.executescript(payload["migration"])
con.executescript(payload["inserts"])

columns = {row[1] for row in con.execute("PRAGMA table_info(users)")}
assert columns == {"id", "name", "email"}, columns
assert con.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 2
assert con.execute("SELECT name FROM users WHERE id=1").fetchone()[0] == "O'Brien"
assert con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='orders'").fetchone()[0] == "orders"
assert con.execute("SELECT name FROM sqlite_master WHERE type='index' AND name='ix_orders_user'").fetchone()[0] == "ix_orders_user"

con.execute("INSERT INTO orders(user_id,total) VALUES(1,10.5)")
try:
    con.execute("INSERT INTO orders(user_id,total) VALUES(1,-1)")
except sqlite3.IntegrityError:
    pass
else:
    raise AssertionError("CHECK constraint was not preserved")

print("SQLite execution tests passed.")
