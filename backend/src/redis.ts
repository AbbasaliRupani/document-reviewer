// BullMQ uses Redis TCP/TLS, not Upstash's HTTP REST API.
export function redisConnection(){
 const url=process.env.REDIS_URL;
 if(!url)throw new Error('REDIS_URL is not configured');
 const redis=new URL(url);
 if(!['redis:','rediss:'].includes(redis.protocol))throw new Error('Use the Redis TCP URL (rediss:// for Upstash), not the HTTPS REST URL');
 return {host:redis.hostname,port:Number(redis.port||6379),username:redis.username?decodeURIComponent(redis.username):undefined,password:redis.password?decodeURIComponent(redis.password):undefined,db:Number(redis.pathname.slice(1)||0),...(redis.protocol==='rediss:'?{tls:{servername:redis.hostname}}:{})};
}
