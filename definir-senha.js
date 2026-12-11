// uso: node definir-senha.js <senha>   (rode dentro de app/)
const crypto = require('crypto'); const { db } = require('./src/server');
const sal = crypto.randomBytes(16).toString('hex'); const h = crypto.scryptSync(process.argv[2], sal, 32).toString('hex');
db.prepare("INSERT INTO config(chave,valor) VALUES('senha',?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor").run(sal + ':' + h);
console.log('senha definida'); process.exit(0);
