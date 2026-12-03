const { body, session, forbidden, unauth, passwordHash } = require('./_core');

const COLUMNS = 'id,username,name,is_admin,active,created_at';
const USERNAME_RE = /^[a-z0-9._-]{3,40}$/;

module.exports = async (req, res) => {
  try {
    const { sql, user } = await session(req);
    if (!user) return unauth(res);
    if (!user.is_admin) return forbidden(res);
    if (req.method === 'GET') {
      return res.status(200).json(await sql.query(`SELECT ${COLUMNS} FROM app_users ORDER BY is_admin DESC,name`));
    }
    const data = body(req);

    if (req.method === 'POST') {
      const username = String(data.username || '').trim().toLowerCase();
      const name = String(data.name || '').trim().slice(0, 120);
      const password = String(data.password || '');
      if (!USERNAME_RE.test(username) || !name) {
        return res.status(400).json({ error: 'Informe o nome e um usuário de 3 a 40 caracteres (letras minúsculas, números, ponto, hífen ou sublinhado).' });
      }
      if (password.length < 10) return res.status(400).json({ error: 'A senha deve ter ao menos 10 caracteres.' });
      const p = passwordHash(password);
      try {
        const rows = await sql.query(
          `INSERT INTO app_users (username,name,password_salt,password_hash,is_admin) VALUES ($1,$2,$3,$4,$5) RETURNING ${COLUMNS}`,
          [username, name, p.salt, p.hash, data.is_admin === true]);
        return res.status(201).json(rows[0]);
      } catch (error) {
        if (error.code === '23505') return res.status(409).json({ error: 'Esse usuário já existe.' });
        throw error;
      }
    }

    if (req.method === 'PATCH') {
      const id = Number(data.id);
      if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Usuário inválido.' });
      const target = (await sql.query('SELECT id,is_admin,active FROM app_users WHERE id=$1', [id]))[0];
      if (!target) return res.status(404).json({ error: 'Usuário não encontrado.' });
      const isAdmin = data.is_admin === undefined ? target.is_admin : data.is_admin === true;
      const active = data.active === undefined ? target.active : data.active === true;
      if (id === user.id && (!isAdmin || !active)) {
        return res.status(400).json({ error: 'Você não pode remover seu próprio acesso de administrador nem se desativar.' });
      }
      const password = data.password === undefined ? null : String(data.password);
      if (password !== null && password.length < 10) return res.status(400).json({ error: 'A senha temporária deve ter ao menos 10 caracteres.' });
      if (password !== null) {
        const p = passwordHash(password);
        await sql.query('UPDATE app_users SET is_admin=$1,active=$2,password_salt=$3,password_hash=$4 WHERE id=$5', [isAdmin, active, p.salt, p.hash, id]);
      } else {
        await sql.query('UPDATE app_users SET is_admin=$1,active=$2 WHERE id=$3', [isAdmin, active, id]);
      }
      if (password !== null || !active) await sql.query('DELETE FROM app_sessions WHERE user_id=$1', [id]);
      return res.status(200).json({ ok: true });
    }

    res.setHeader('Allow', 'GET,POST,PATCH');
    return res.status(405).end();
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Não foi possível atualizar os acessos.' });
  }
};
