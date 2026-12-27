import { Pool,type PoolClient } from 'pg';
import { config } from './config.js';

let control:Pool|undefined;
let ordinary:Pool|undefined;
export function controlDb() {
  const url=config().controlDatabaseUrl;
  if(!url) throw new Error('CONTROL_DATABASE_URL is not configured');
  return control??=new Pool({connectionString:url,max:5,connectionTimeoutMillis:5000});
}
export function ordinaryDb() {
  const url=config().databaseUrl;
  if(!url) throw new Error('DATABASE_URL is not configured');
  return ordinary??=new Pool({connectionString:url,max:5,connectionTimeoutMillis:5000});
}
export async function scoped<T>(actor:{userId:string;sessionId:string},action:(db:PoolClient)=>Promise<T>):Promise<T> {
  const db=await ordinaryDb().connect();
  try {
    await db.query('begin');
    await db.query('set local role authenticated');
    await db.query("select set_config('app.actor_id',$1,true),set_config('app.session_id',$2,true)",
      [actor.userId,actor.sessionId]);
    const result=await action(db);
    await db.query('commit');
    return result;
  } catch(error){await db.query('rollback');throw error;}
  finally{db.release();}
}
