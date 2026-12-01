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
import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public class OfflineSpeechIntegrationTest {
    @Test public void bundledModelsLoadAndEnglishSpeechIsRecognized() throws Exception {
        Context target=InstrumentationRegistry.getInstrumentation().getTargetContext();
        Context tests=InstrumentationRegistry.getInstrumentation().getContext();
        LibVosk.vosk_set_log_level(-1);
        for(String language:new String[]{"en","ru","kk"}) {
            File path=OfflineSpeechPlugin.installModel(target,language,()->{});
            try(Model model=new Model(path.getAbsolutePath());Recognizer recognizer=new Recognizer(model,16000f)) {
                StringBuilder words=new StringBuilder();
                if(language.equals("en")) {
                    try(InputStream in=tests.getAssets().open("stt-test.pcm")) {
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
                }
            }
        }
    }
}
