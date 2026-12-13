const express = require("express");
const multer = require("multer");
const OpenAI = require("openai");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
require("dotenv").config();
const app = express();
const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 500 * 1024 * 1024 } });
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
app.use(express.json());
const page = `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ترجملي AI</title><style>*{box-sizing:border-box} body{margin:0;font-family:Arial;background:linear-gradient(145deg,#10152f,#202c55);color:white;padding:20px} .container{max-width:520px;margin:30px auto;background:#ffffff12;border:1px solid #ffffff25;border-radius:25px;padding:25px;text-align:center} h1{color:#71e5dc} p{color:#d7dced;line-height:1.8} .upload{display:block;background:#ffffff12;border:2px dashed #71e5dc;padding:25px;border-radius:16px;margin:20px 0} input[type=file]{width:100%;margin-top:15px} button{width:100%;padding:16px;border:0;border-radius:14px;background:#71e5dc;color:#14213d;font-size:18px;font-weight:bold} #status{margin-top:20px;line-height:1.8} a{color:#71e5dc}</style></head><body><div class="container"><div style="font-size:45px">🌐</div><h1>ترجملي AI</h1><p>ترجم الفيديوهات إلى العربية، ترجمة مكتوبة + دبلجة بصوت نسائي.</p><label class="upload">🎬 اختاري الفيديو<input id="video" type="file" accept="video/*"></label><button id="start" onclick="startTranslation()">ابدئي الترجمة والدبلجة</button><div id="status"></div></div><script>async function startTranslation(){const file=document.getElementById("video").files[0];const status=document.getElementById("status");const button=document.getElementById("start");if(!file){status.textContent="من فضلك اختاري فيديو أولاً.";return;}button.disabled=true;status.textContent="جاري رفع الفيديو ومعالجته...";try{const data=new FormData();data.append("video",file);const response=await fetch("/translate",{method:"POST",body:data});const result=await response.json();if(!response.ok) throw new Error(result.error||"حدث خطأ");status.innerHTML="✅ تمت معالجة "+result.chunks+" جزء!<br><a href='"+result.download+"'>اضغطي هنا لتنزيل الفيديو المترجم</a>";}catch(e){status.textContent="تعذر إكمال العملية: "+e.message;}button.disabled=false;}</script></body></html>`;
app.get("/", (req, res) => res.send(page));
function runFFmpeg(args){ return new Promise((resolve, reject)=>{ execFile("ffmpeg", args, (error, stdout, stderr)=>{ if(error) return reject(new Error(stderr || error.message)); resolve(); }); }); }
function formatSRTTime(sec){ const h=Math.floor(sec/3600), m=Math.floor(sec%3600/60), s=Math.floor(sec%60), ms=Math.floor((sec%1)*1000); return String(h).padStart(2,'0')+":"+String(m).padStart(2,'0')+":"+String(s).padStart(2,'0')+","+String(ms).padStart(3,'0'); }
app.post("/translate", upload.single("video"), async (req, res)=>{
  if(!req.file) return res.status(400).json({ error: "لم يتم اختيار فيديو." });
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "tarjimly-"));
  const input = req.file.path; const output = path.join(folder, "translated.mp4");
  try{
    if(!process.env.OPENAI_API_KEY) throw new Error("مفتاح OpenAI API غير مضبوط على الخادم.");
    let duration = 0;
    try{ const probe = await new Promise((resolve)=>{ execFile("ffprobe", ["-v","error","-show_entries","format=duration","-of","default=noprint_wrappers=1:nokey=1", input], (e, stdout)=> resolve(stdout)); }); duration = parseFloat(probe) || 0; }catch(_){}
    const CHUNK = 300; const chunksCount = duration > 0 ? Math.ceil(duration / CHUNK) : 1;
    let allOriginal = []; let allArabic = []; let allDubFiles = []; let srtContent = ""; let srtIndex = 1;
    for(let i=0; i<chunksCount; i++){
      const start = i * CHUNK; const chunkAudio = path.join(folder, `chunk-${i}.mp3`);
      await runFFmpeg(["-y","-i",input,"-ss",String(start),"-t",String(CHUNK),"-vn","-ac","1","-b:a","64k",chunkAudio]);
      const transcription = await openai.audio.transcriptions.create({ file: fs.createReadStream(chunkAudio), model: "whisper-1" });
      const originalText = (transcription.text || "").trim(); if(!originalText) continue;
      const translation = await openai.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "system", content: "ترجم النص التالي إلى العربية ترجمة طبيعية وواضحة، وحافظ على المعنى. رجع الترجمة فقط بدون أي شرح." }, { role: "user", content: originalText }] });
      const arabicText = translation.choices[0].message.content.trim();
      const speech = await openai.audio.speech.create({ model: "tts-1", voice: "nova", input: arabicText, response_format: "mp3" });
      const dubFile = path.join(folder, `dub-${i}.mp3`); fs.writeFileSync(dubFile, Buffer.from(await speech.arrayBuffer())); allDubFiles.push(dubFile);
      allOriginal.push(originalText); allArabic.push(arabicText);
      const end = Math.min(start + CHUNK, duration || start + CHUNK);
      srtContent += `${srtIndex++}\n${formatSRTTime(start)} --> ${formatSRTTime(end)}\n${originalText}\n${arabicText}\n\n`;
    }
    if(allArabic.length === 0) throw new Error("لم يتم العثور على كلام واضح في الفيديو.");
    const fullArabic = allArabic.join(" "); const fullOriginal = allOriginal.join(" ");
    const concatList = path.join(folder, "concat.txt"); fs.writeFileSync(concatList, allDubFiles.map(f=>`file '${f}'`).join("\n"));
    const mergedDub = path.join(folder, "merged-dub.mp3"); await runFFmpeg(["-y","-f","concat","-safe","0","-i",concatList,"-c","copy",mergedDub]);
    const srtFile = path.join(folder, "subs.srt"); fs.writeFileSync(srtFile, srtContent);
    const srtPathEscaped = srtFile.replace(/\\/g,"/").replace(/:/g,"\\:");
    await runFFmpeg(["-y","-i",input,"-i",mergedDub,"-filter_complex",`[0:v]subtitles='${srtPathEscaped}':force_style='FontSize=22,PrimaryColour=&HFFFFFF&,OutlineColour=&H80000000&,BorderStyle=1,Alignment=2,MarginV=30'[v];[0:a]volume=0.18[original];[1:a]volume=1,apad[dub];[original][dub]amix=inputs=2:duration=first:dropout_transition=2[a]`,"-map","[v]","-map","[a]","-c:v","libx264","-preset","veryfast","-c:a","aac","-shortest",output]);
    const downloads = path.join(os.tmpdir(), "tarjimly-downloads"); fs.mkdirSync(downloads, { recursive: true });
    const fileName = path.basename(folder) + ".mp4"; fs.copyFileSync(output, path.join(downloads, fileName));
    res.json({ message: "تمت معالجة الفيديو", chunks: allArabic.length, originalText: fullOriginal, arabicText: fullArabic, download: "/download/" + fileName });
  }catch(error){ console.error(error); res.status(500).json({ error: error.message || "حدث خطأ أثناء معالجة الفيديو." }); }
  finally{ try{ fs.unlinkSync(input); }catch(_){} setTimeout(()=>{ fs.rm(folder, { recursive: true, force: true }, ()=>{}); }, 10*60*1000); }
});
app.get("/download/:file", (req, res)=>{ const downloads = path.join(os.tmpdir(), "tarjimly-downloads"); const filename = path.basename(req.params.file); const file = path.join(downloads, filename); if(!fs.existsSync(file)) return res.status(404).send("انتهت صلاحية رابط التنزيل."); res.download(file, "Tarjimly-Arabic.mp4", ()=>{ try{ fs.unlinkSync(file); }catch(_){} }); });
const PORT = process.env.PORT || 3000; app.listen(PORT, ()=> console.log("Tarjimly AI is running on port " + PORT));
// redeploy
