package com.baurp.trivochat;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.vosk.LibVosk;
import org.vosk.Model;
import org.vosk.Recognizer;
import org.json.JSONObject;
import java.io.File;
import java.io.InputStream;
import java.io.RandomAccessFile;
import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public class OfflineSpeechIntegrationTest {
    @Test public void bundledModelsLoadAndEnglishRussianSpeechIsRecognized() throws Exception {
        Context target=InstrumentationRegistry.getInstrumentation().getTargetContext();
        Context tests=InstrumentationRegistry.getInstrumentation().getContext();
        LibVosk.vosk_set_log_level(-1);
        for(String language:new String[]{"en","ru","kk"}) {
            File path=OfflineSpeechPlugin.installModel(target,language,()->{});
            if(language.equals("en")) {
                // Deliberately damage one cached byte without changing length
                // or the version marker, then exercise actual repair.
                File config=new File(path,"conf/mfcc.conf");
                int first;
                try(RandomAccessFile file=new RandomAccessFile(config,"rw")) {
                    first=file.readUnsignedByte();
                    file.seek(0);file.write(first^1);
                }
                path=OfflineSpeechPlugin.installModel(target,language,()->{});
                try(RandomAccessFile repaired=new RandomAccessFile(new File(path,"conf/mfcc.conf"),"r")) {
                    assertEquals("Corrupt cache must be repaired",first,repaired.readUnsignedByte());
                }
            }
            try(Model model=new Model(path.getAbsolutePath());Recognizer recognizer=new Recognizer(model,16000f)) {
                StringBuilder words=new StringBuilder();
                if(!language.equals("kk")) {
                    try(InputStream in=tests.getAssets().open(language.equals("ru")?"stt-test-ru.pcm":"stt-test.pcm")) {
                        byte[] block=new byte[3200];
                        int size;
                        while((size=in.read(block))!=-1) {
                            assertEquals("PCM alignment",0,size%2);
                            if(recognizer.acceptWaveForm(block,size))
                                words.append(' ').append(new JSONObject(recognizer.getResult()).getString("text"));
                        }
                    }
                } else {
                    byte[] silence=new byte[32000];
                    recognizer.acceptWaveForm(silence,silence.length);
                }
                words.append(' ').append(new JSONObject(recognizer.getFinalResult()).getString("text"));
                if(language.equals("en")) {
                    // A genuine speech fixture, not a mocked recognizer or
                    // merely successful JNI load. Avoid exact sentence WER
                    // requirement for a synthetic voice.
                    assertTrue("Expected count words",words.toString().matches("(?s).*\\b(one|two|three|four|five)\\b.*"));
                } else if(language.equals("ru")) {
                    // Android ICU does not support Java's (?U) flag.
                    boolean recognized=false;
                    for(String word:words.toString().trim().split("\\s+")) {
                        if ("один".equals(word) || "два".equals(word) || "три".equals(word) ||
                            "четыре".equals(word) || "пять".equals(word)) recognized=true;
                    }
                    assertTrue("Expected Russian count words",recognized);
                }
            }
        }
    }
}
