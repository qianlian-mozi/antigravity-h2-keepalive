const fs=require('fs'),path=require('path'),vm=require('vm'),p=process.env.KEEPALIVE_CMD,src=fs.readFileSync(p,'utf8'),m='\n//@@'+'NODE_JS_START@@',i=src.indexOf(m);
if(i<0)throw new Error('marker missing');
vm.runInThisContext('(function(require,__filename,__dirname){'+src.slice(i+m.length)+'\n})',{filename:p})(require,p,path.dirname(p));
