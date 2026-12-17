import {Database} from 'bun:sqlite'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'

export class Store {
  constructor(dir) {
    mkdirSync(dir,{recursive:true,mode:0o700})
    this.db=new Database(join(dir,'queue.sqlite'),{create:true})
    this.db.exec('PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS state(k TEXT PRIMARY KEY, v TEXT NOT NULL)')
    this.save=this.db.query('INSERT OR REPLACE INTO state VALUES (?,?)')
  }
  load() {
    const raw = this.db.query("SELECT v FROM state WHERE k='queue'").get()?.v
    return raw ? JSON.parse(raw) : {enabled:true,jobs:[],cooldown:0,parallel:2}
  }
  write(s) { this.save.run('queue',JSON.stringify(s)) }
  close() { this.db.close() }
}
