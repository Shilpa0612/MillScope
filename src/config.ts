export type Config={env:'development'|'test'|'staging'|'production';port:number;
  supabaseUrl:string;anonKey:string;serviceKey:string;controlDatabaseUrl:string;databaseUrl:string};
export function config(env:NodeJS.ProcessEnv=process.env):Config {
  const stage=env.APP_ENV??'development';
  if(!['development','test','staging','production'].includes(stage)) throw new Error('Invalid APP_ENV');
  const port=Number(env.PORT??3000);
  if(!Number.isInteger(port)||port<1||port>65535) throw new Error('Invalid PORT');
  for(const key of ['SUPABASE_URL','SUPABASE_ANON_KEY','SUPABASE_SERVICE_ROLE_KEY','CONTROL_DATABASE_URL','DATABASE_URL']) {
    if(stage!=='development'&&stage!=='test'&&!env[key]) throw new Error(`${key} is required`);
  }
  return {env:stage as Config['env'],port,supabaseUrl:env.SUPABASE_URL??'',
    anonKey:env.SUPABASE_ANON_KEY??'',serviceKey:env.SUPABASE_SERVICE_ROLE_KEY??'',
    controlDatabaseUrl:env.CONTROL_DATABASE_URL??'',
    databaseUrl:env.DATABASE_URL??''};
}
