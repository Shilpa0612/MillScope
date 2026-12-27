import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter,NestFastifyApplication } from '@nestjs/platform-fastify';
import { config } from './config.js';
import { AppModule } from './module.js';

async function main(){
  const app=await NestFactory.create<NestFastifyApplication>(AppModule,new FastifyAdapter({logger:true}));
  app.enableShutdownHooks();
  await app.listen(config().port,'0.0.0.0');
}
main().catch(error=>{console.error(error instanceof Error?error.message:'Startup failed');process.exitCode=1;});
