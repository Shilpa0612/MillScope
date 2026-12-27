import { Injectable } from '@nestjs/common';
import { createClient,type SupabaseClient } from '@supabase/supabase-js';
import { config } from './config.js';

export const STORAGE_BUCKET='millscope-private';

@Injectable()
export class StorageGateway {
  private client?:SupabaseClient;
  private supabase(){
    const c=config();if(!c.supabaseUrl||!c.serviceKey) throw new Error('Supabase Storage is not configured');
    return this.client??=createClient(c.supabaseUrl,c.serviceKey,
      {auth:{persistSession:false,autoRefreshToken:false}});
  }
  async signedUpload(path:string){
    const {data,error}=await this.supabase().storage.from(STORAGE_BUCKET)
      .createSignedUploadUrl(path,{upsert:false});
    if(error||!data?.signedUrl) throw new Error('Could not create upload link');
    return data.signedUrl;
  }
  async download(path:string):Promise<Buffer|null>{
    const {data,error}=await this.supabase().storage.from(STORAGE_BUCKET).download(path);
    if(error){if(String((error as {statusCode?:string}).statusCode)==='404') return null;
      throw new Error('Could not read stored object');}
    if(!data) return null;
    return Buffer.from(await data.arrayBuffer());
  }
  async signedDownload(path:string,seconds:number){
    const {data,error}=await this.supabase().storage.from(STORAGE_BUCKET).createSignedUrl(path,seconds);
    if(error||!data?.signedUrl) throw new Error('Could not create download link');
    return data.signedUrl;
  }
  async remove(path:string){
    const {error}=await this.supabase().storage.from(STORAGE_BUCKET).remove([path]);
    if(error) throw new Error('Could not remove stored object');
  }
}
