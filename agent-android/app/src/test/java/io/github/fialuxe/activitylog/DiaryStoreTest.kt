// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class DiaryStoreTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()

    @Test fun anUpdateKeepsWhatWasWritten() {
        DiaryStore(context, "old.db").use { store ->
            store.save(Note(1, 1000, NoteKind.DID, "散歩"))
            store.rewrite("pc:1", Edit(1000, "図鑑"))
            // As version 2.5 left it.
            store.writableDatabase.execSQL("DROP TABLE projects")
            store.writableDatabase.execSQL("DROP TABLE shared")
            store.writableDatabase.execSQL("DROP TABLE ticks")
            store.writableDatabase.version = 2
        }
        DiaryStore(context, "old.db").use { store ->
            assertEquals(listOf("散歩"), store.notes(0, 2000).map { it.text })
            assertEquals(mapOf("pc:1" to Edit(1000, "図鑑")), store.edits(0, 2000))
            store.nameProject("zukan", "図鑑")
            store.nameProject("zukan", "図鑑づくり")
            assertEquals(mapOf("zukan" to "図鑑づくり"), store.projects())
        }
    }
}
