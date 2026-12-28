---
유형: 개념
주제: Java
상태: 진행
tags:
  - JVM
---
## 전체 흐름

```
개발자가 코드 작성
        │
        ▼
MyApp.java  (소스코드)
        │
        │  javac (빌드 타임)
        ▼
MyApp.class (바이트코드)
        │
        │  java 명령어 → JVM 시작 (런타임)
        ▼
┌─────────────────────────────┐
│  ① Class Loader             │
│     .class → 메모리에 올림   │
├─────────────────────────────┤
│  ② Runtime Data Areas       │
│     Heap, Stack 등 초기화    │
├─────────────────────────────┤
│  ③ Execution Engine         │
│     Interpreter로 실행 시작  │
│     핫 코드 → JIT 컴파일     │
├─────────────────────────────┤
│  ④ GC                       │
│     죽은 객체 수거            │
└─────────────────────────────┘
        │
        ▼
   기계어 실행 (CPU)
```

---

## 단계별 상세

### 빌드 타임 — javac

```java
// MyApp.java
public class MyApp {
    public static void main(String[] args) {
        String msg = "hello";
        System.out.println(msg);
    }
}
```

```bash
javac MyApp.java
```

javac가 하는 일:

```
문법 검사      : 잘못된 문법 → 컴파일 에러
타입 검사      : 타입 불일치 → 컴파일 에러
바이트코드 생성 : MyApp.class 파일 생성
```

결과물인 바이트코드를 들여다보면:

```bash
javap -c MyApp.class  # 바이트코드 역어셈블

public static void main(java.lang.String[]);
  Code:
     0: ldc           #7   // String "hello"
     2: astore_1           // 변수 msg에 저장
     3: getstatic     #9   // System.out 가져오기
     6: aload_1            // msg 로드
     7: invokevirtual #15  // println 호출
    10: return
```

이 시점에서 CPU는 아직 아무것도 실행하지 않았다. 플랫폼 중립적인 바이트코드만 만들어진 상태다.

---

### 런타임 시작 — JVM 초기화

```bash
java MyApp
```

이 명령어가 실행되면:

```
1. JVM 프로세스 시작
2. Heap, Stack, Metaspace 등 메모리 영역 초기화
3. Bootstrap ClassLoader 준비
   → java.lang.Object, java.lang.String 등 핵심 클래스 로딩
4. main 스레드 생성
```

---

### Class Loading — 클래스를 메모리에 올리기

```
MyApp.class 로딩 요청
        │
        ▼
Parent Delegation
Bootstrap → Extension → Application 순으로 위임
        │
        ▼
Application ClassLoader가 MyApp.class 발견
        │
        ▼
Loading     : 바이트코드를 메모리에 읽어들임
Linking     : 바이트코드 유효성 검증
              심볼 참조 연결 (System.out이 실제로 뭔지 연결)
Initializing: static 블록 실행, static 변수 초기화
        │
        ▼
Metaspace에 클래스 메타데이터 저장
(클래스 이름, 메서드 목록, 필드 목록 등)
```

---

### 실행 — Interpreter와 JIT

```
main() 호출
        │
        ▼
Stack에 main() Frame 추가
        │
        ▼
Interpreter가 바이트코드 한 줄씩 실행

ldc "hello"       → Heap에 String 객체 생성
astore_1          → Stack Frame의 변수 슬롯에 참조 저장
getstatic         → Metaspace에서 System.out 참조 가져옴
invokevirtual     → println() 호출
                     Stack에 println() Frame 추가
                     실행
                     Frame 제거
return            → main() Frame 제거
```

호출이 쌓이면서 JIT이 개입한다:

```
처음엔 Interpreter로 실행
        │
        │ 호출 횟수 카운팅
        ▼
임계값 초과 (기본 10,000회)
        │
        ▼
C1 컴파일러 → 기본 최적화된 기계어
        │
        │ 더 hot해지면
        ▼
C2 컴파일러 → 공격적 최적화
              인라이닝, Escape Analysis 등
        │
        ▼
Code Cache에 저장
이후 호출은 기계어 직접 실행
```

---

### GC — 메모리 수거

실행 중 객체 생성과 수거가 계속 일어난다:

```
new String("hello")
        │
        ▼
TLAB에서 Eden에 할당 (동기화 없이 빠르게)
        │
        │ Eden이 꽉 참
        ▼
Minor GC 발생 (STW)
살아있는 객체 → Survivor로 복사
죽은 객체    → 수거
        │
        │ age 초과
        ▼
Old Gen으로 승격
        │
        │ Old Gen이 꽉 참
        ▼
Major GC 발생 (STW, 오래 걸림)
```

---

## 빌드 타임 vs 런타임 한 눈에

```
빌드 타임                    런타임
─────────────────────────────────────────────
javac 실행                   java 명령어 실행
.java → .class               JVM 위에서 .class 실행
문법/타입 오류 검출           NullPointerException 등 발생
플랫폼 중립 바이트코드 생성   플랫폼별 기계어로 변환 및 실행
한 번만 수행                 매 실행마다 수행
```

---

## 한 줄 정리

```
javac  : .java → .class        (빌드 타임, 한 번)
JVM    : .class → 기계어 실행  (런타임, 매번)
  ├── Class Loader : 클래스를 메모리에 올림
  ├── Interpreter  : 바이트코드를 즉시 실행
  ├── JIT          : 핫 코드를 기계어로 최적화
  └── GC           : 죽은 객체 수거
```

> Java 코드는 javac가 바이트코드로 번역하고, JVM이 그 바이트코드를 받아서 실행, 메모리 관리, 최적화를 담당한다. 개발자가 `java MyApp`을 치는 순간부터는 전부 JVM의 영역이다.

---

## Java의 실행 구조: main을 기반으로 클래스를 객체화

### 핵심 개념부터

다른 언어(Python, C 등)는 파일을 위에서 아래로 그냥 실행하거나, 함수를 바로 정의해서 씁니다.

Java는 **모든 것이 클래스 안에** 있어야 합니다. 코드 한 줄도 클래스 밖에 존재할 수 없어요.

---

### main 메서드 — 진입점

```java
public class Main {
    public static void main(String[] args) {
        // 여기서부터 시작
    }
}
```

JVM(Java 가상머신)이 프로그램을 실행할 때 **`main` 메서드를 찾아서 시작**합니다. `public static void main(String[] args)` — 이 시그니처는 약속이라 바꿀 수 없어요.

> Python의 `if __name__ == "__main__":` 과 같은 역할이지만, Java에서는 강제입니다.

---

### "클래스를 객체화" — 이게 핵심

클래스는 **설계도**, 객체는 **실제로 만들어진 것**입니다.

```java
// 설계도 (클래스)
public class Dog {
    String name;

    void bark() {
        System.out.println(name + ": 멍멍!");
    }
}

// main에서 객체화 (인스턴스 생성)
public class Main {
    public static void main(String[] args) {
        Dog myDog = new Dog();   // 설계도로 실제 객체를 생성
        myDog.name = "콩이";
        myDog.bark();             // 콩이: 멍멍!
    }
}
```

`new Dog()` 가 **객체화(인스턴스화)** 입니다. 설계도를 보고 실물을 찍어내는 것.

---

### 왜 "main을 기반으로" 라고 하냐면

프로그램의 흐름이 항상 **main에서 시작**되고, main에서 필요한 객체들을 만들어서 동작시키는 구조이기 때문입니다.

```
JVM 실행
  └─► main() 호출
        └─► new SomeClass() → 객체 생성
              └─► 객체의 메서드 호출 → 실제 로직 수행
```

---

### 다른 언어와 비교하면

| |Python|Java|
|---|---|---|
|코드 위치|파일 어디든|반드시 클래스 안|
|진입점|`if __name__ == "__main__"` (선택)|`main()` (필수)|
|실행 단위|함수/스크립트|객체|
|자유도|높음|낮음 (대신 구조화)|

---

### 한 줄 요약

> Java는 **"main에서 시작해서, 필요한 클래스를 객체로 만들고, 그 객체들이 서로 협력하며 동작"** 하는 언어입니다.

처음엔 왜 이렇게 복잡하게 하나 싶지만, 규모가 커질수록 이 구조 덕분에 관리가 훨씬 쉬워집니다. Spring Boot도 결국 이 구조의 연장선이에요.

### 핵심 — "Write Once, Run Anywhere"

Java가 이런 구조를 택한 이유가 여기 있습니다.

```
          [Windows]
.class ──► JVM(Windows용) ──► 실행
          [Mac]
.class ──► JVM(Mac용)     ──► 실행
          [Linux]
.class ──► JVM(Linux용)   ──► 실행
```

**같은 `.class` 파일**이 어떤 OS에서든 동작합니다. OS별로 다른 건 JVM이고, 개발자는 신경 쓸 필요 없어요.

> C는 OS마다 다시 컴파일해야 합니다. Java는 `.class` 하나로 어디서든 실행.
