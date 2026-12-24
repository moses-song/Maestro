import {realpathSync,lstatSync,openSync,readSync,closeSync,fstatSync,opendirSync,unlinkSync,existsSync,mkdirSync} from 'node:fs'
import {resolve,join,relative,sep} from 'node:path'
import {createHash} from 'node:crypto'
export type Candidate={name:string;size:number;id:string;stamp:number}

function ensure(value:unknown):asserts value {
 if (!value) throw new Error('정리 경로나 파일이 변경되었습니다. 다시 확인하세요.')
}
function segment(root:string,name:string,create=false) {
 ensure(name && !/[\\/:*?"<>|\x00-\x1f]/.test(name) && !/[. ]$/.test(name))
 const path=join(root,name)
 if(create&&!existsSync(path)) mkdirSync(path,{mode:0o700})
 const st=lstatSync(path)
 ensure(st.isDirectory()&&!st.isSymbolicLink()&&realpathSync.native(path)===path)
 return path
}
export function runPath(cwd:string,folder:string,create=false) {
 ensure(realpathSync.native(cwd)===resolve(cwd)&&/^\d{4}-\d\d-\d\d_\d{6}_.+_[a-f0-9]{12}$/.test(folder))
 return segment(segment(cwd,'Maestro',create),folder,create)
}
function fingerprint(root:string,name:string) {
 const pieces=name.split('/')
 const last=pieces.pop()!
 const parent=pieces.reduce((p,x)=>segment(p,x),root)
 ensure(last&&!/[\\/:*?"<>|\x00-\x1f]/.test(last)&&!/[. ]$/.test(last))
 const path=join(parent,last)
 const file=lstatSync(path)
 ensure(file.isFile()&&!file.isSymbolicLink()&&file.nlink===1&&realpathSync.native(path)===path&&file.size<=64*1024**2)
 const fd=openSync(path,'r')
 try {
   const before=fstatSync(fd)
   ensure(before.ino===file.ino&&before.dev===file.dev&&before.size===file.size)
   const hash=createHash('sha256').update(JSON.stringify([name,file.ino,file.dev,file.ctimeMs,file.mtimeMs,file.size]))
   const buf=Buffer.allocUnsafe(65536)
   for(let remaining=file.size;remaining>0;){
     const size=readSync(fd,buf,0,Math.min(buf.length,remaining),null)
     ensure(size>0)
     hash.update(buf.subarray(0,size)); remaining-=size
   }
   const after=fstatSync(fd)
   ensure(before.mtimeMs===after.mtimeMs&&before.ctimeMs===after.ctimeMs&&after.nlink===1)
   return {path,entry:{name,size:file.size,id:hash.digest('hex'),stamp:file.mtimeMs}}
 }finally{closeSync(fd)}
}
// Enumerate only the reserved per-run scratch folder. Do not follow links or scan an entire project.
export function capture(cwd:string,folder:string) {
 const result:Candidate[]=[]
 const base=runPath(cwd,folder)
 if(!existsSync(join(base,'work'))) return result
 const root=segment(base,'work')
 let scanned=0,bytes=0
 function visit(path:string,depth:number) {
   const dir=opendirSync(path)
   try{
    while(depth<8&&scanned++<400&&bytes<128*1024**2){
     const item=dir.readSync()
     if(!item)break
     if(item.isSymbolicLink()||item.name.startsWith('.'))continue
     try {
       if(item.isDirectory()) visit(segment(path,item.name),depth+1)
       if(item.isFile()){
         const name=relative(root,join(path,item.name)).split(sep).join('/')
         const {entry}=fingerprint(root,name)
         bytes+=entry.size;result.push(entry)
       }
     }catch{ /* Changed or inaccessible files are never added. */ }
    }
   } finally {dir.closeSync()}
 }
 visit(root,0)
 return result
}
export function selectedCleanup(cwd:string,folder:string,manifest:Candidate[],selected:string[]) {
 ensure(Array.isArray(selected)&&selected.length&&selected.length<=manifest.length&&new Set(selected).size===selected.length)
 const get=(id:string)=>{
  const f=manifest.find(x=>x.id===id)
  ensure(f)
  const root=segment(runPath(cwd,folder),'work')
  const {entry,path}=fingerprint(root,f.name)
  ensure(entry.id===f.id && entry.size===f.size && entry.stamp===f.stamp)
  return path
 }
 selected.forEach(get)
 for(const id of selected) unlinkSync(get(id))
}
